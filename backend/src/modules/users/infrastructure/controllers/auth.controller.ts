import {
  Controller,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
  Request,
  UnauthorizedException,
  BadRequestException,
  ForbiddenException,
  Inject,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AuthGuard } from '@nestjs/passport';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBody,
} from '@nestjs/swagger';
import { Throttle, SkipThrottle } from '@nestjs/throttler';

import { MFA_REPOSITORY } from '../../application/ports/mfa.repository.port';
import type { MfaRepositoryPort } from '../../application/ports/mfa.repository.port';
import { USER_REPOSITORY } from '../../application/ports/user.repository.port';
import type { UserRepositoryPort, UserEntityPort } from '../../application/ports/user.repository.port';
import { MFA_REQUIRED_ROLES, UserRole, UserRoleVO } from '../../domain/value-objects/user-role.vo';
import { Public } from '../decorators/auth.decorators';
import { TokenType } from '../persistence/entities/verification-token.orm-entity';
import { VerificationTokenRepository } from '../persistence/repositories/verification-token.repository';
import { JwtTokenService, TokenPair } from '../services/jwt.service';
import { PasswordService } from '../services/password.service';
import { ValidatedUser } from '../strategies/local.strategy';

import {
  RegisterUserDto,
  LoginDto,
  VerifyEmailDto,
  RequestPasswordResetDto,
  ResendVerificationDto,
  ResetPasswordDto,
  RefreshTokenDto,
} from './dtos/auth.dto';

/**
 * Auth response interface
 */
interface AuthResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    role: string;
  };
}

/**
 * Register response interface
 */
/**
 * Password accepted; the session opens only after the second factor.
 * ENROLL: first sign-in, the authenticator must be set up. VERIFY: enter a code.
 */
interface MfaChallengeResponse {
  mfaRequired: true;
  mfaMethod: 'ENROLL' | 'VERIFY';
  mfaToken: string;
  expiresIn: number;
}

interface RegisterResponse {
  userId: string;
  message: string;
}

/**
 * Refresh response interface
 */
interface RefreshResponse {
  accessToken: string;
  expiresIn: number;
}

/**
 * Success response interface
 */
interface SuccessResponse {
  message: string;
}

/**
 * Authentication Controller
 *
 * Handles all authentication-related endpoints:
 * - User registration
 * - Login/Logout
 * - Email verification
 * - Password reset
 * - Token refresh
 *
 * @route /api/auth
 */
@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly jwtService: JwtTokenService,
    private readonly passwordService: PasswordService,
    @Inject(USER_REPOSITORY)
    private readonly userRepository: UserRepositoryPort,
    private readonly verificationTokenRepository: VerificationTokenRepository,
    private readonly eventEmitter: EventEmitter2,
    private readonly configService: ConfigService,
    @Inject(MFA_REPOSITORY)
    private readonly mfaRepository: MfaRepositoryPort,
  ) {}

  /**
   * Register a new user
   *
   * @route POST /api/auth/register
   */
  @Public()
  @Post('register')
  @Throttle({
    short: { ttl: 3600000, limit: 3 },
    medium: { ttl: 3600000, limit: 3 },
    long: { ttl: 3600000, limit: 3 },
  })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Register a new user' })
  @ApiResponse({
    status: 201,
    description: 'User successfully registered',
  })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiResponse({ status: 422, description: 'Email already exists' })
  @ApiResponse({ status: 429, description: 'Too many requests' })
  async register(@Body() dto: RegisterUserDto): Promise<RegisterResponse> {
    // Check if email already exists
    const existingUser = await this.userRepository.existsByEmail(dto.email);
    if (existingUser) {
      throw new BadRequestException('Email already registered');
    }

    // Hash password
    const hashedPassword = await this.passwordService.createHashedPassword(
      dto.password,
    );

    // Generate user ID
    const userId = crypto.randomUUID();

    // Create user entity
    const user: UserEntityPort = {
      id: userId,
      email: dto.email.toLowerCase(),
      firstName: dto.firstName,
      lastName: dto.lastName,
      role: UserRole.PARTICIPANT,
      phone: dto.phone || null,
      passwordHash: hashedPassword.hash,
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    // Save user
    await this.userRepository.save(user);

    // Generate email verification token and emit event
    const verificationToken =
      await this.verificationTokenRepository.createEmailVerificationToken(userId);

    const frontendUrl = this.configService.get<string>(
      'app.frontendUrl',
      'http://localhost:3001',
    );
    const verificationUrl = `${frontendUrl}/verify-email?token=${verificationToken}`;

    this.eventEmitter.emit('user.registered', {
      userId,
      email: dto.email.toLowerCase(),
      firstName: dto.firstName,
      verificationToken,
      verificationUrl,
    });

    this.logger.log(`User registered: ${userId}, verification email queued`);

    return {
      userId,
      message:
        'Registration successful. Please check your email to verify your account.',
    };
  }

  /**
   * Login with email and password
   *
   * @route POST /api/auth/login
   */
  @Public()
  @UseGuards(AuthGuard('local'))
  @Post('login')
  @Throttle({
    short: { ttl: 900000, limit: 5 },
    medium: { ttl: 900000, limit: 5 },
    long: { ttl: 900000, limit: 5 },
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Login with email and password' })
  @ApiBody({ type: LoginDto })
  @ApiResponse({
    status: 200,
    description:
      'Login successful (tokens), or { mfaRequired, mfaMethod, mfaToken } when a second factor is required',
  })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  @ApiResponse({ status: 403, description: 'Email not verified or account deactivated' })
  @ApiResponse({ status: 429, description: 'Too many login attempts' })
  async login(
    @Request() req: { user: ValidatedUser },
  ): Promise<AuthResponse | MfaChallengeResponse> {
    const user = req.user;

    // Check if email is verified
    if (!user.emailVerified) {
      throw new ForbiddenException(
        'Email not verified. Please verify your email address.',
      );
    }

    // Administrators (and any account that enabled it) need a second factor:
    // no session is opened until /auth/mfa/* succeeds.
    const mfa = await this.mfaRepository.getState(user.userId);
    const role = user.role as UserRole;
    if (UserRoleVO.fromEnum(role).requiresMfa() || mfa?.enabledAt) {
      return {
        mfaRequired: true,
        mfaMethod: mfa?.enabledAt ? 'VERIFY' : 'ENROLL',
        mfaToken: this.jwtService.signMfaChallengeToken(user.userId),
        expiresIn: this.jwtService.getMfaChallengeExpiration(),
      };
    }

    // Generate token pair
    const tokens: TokenPair = this.jwtService.generateTokenPair({
      userId: user.userId,
      email: user.email,
      role: user.role as UserRole,
    });

    // Update last login timestamp
    await this.userRepository.updateLastLogin(user.userId);

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
      user: {
        id: user.userId,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
      },
    };
  }

  /**
   * Verify email address
   *
   * @route POST /api/auth/verify-email
   */
  @Public()
  @Post('verify-email')
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify email address with token' })
  @ApiResponse({ status: 200, description: 'Email verified successfully' })
  @ApiResponse({ status: 400, description: 'Invalid or expired token' })
  async verifyEmail(@Body() dto: VerifyEmailDto): Promise<SuccessResponse> {
    // Find and validate verification token
    const tokenEntity = await this.verificationTokenRepository.findValidToken(
      dto.token,
      TokenType.EMAIL_VERIFICATION,
    );

    if (!tokenEntity) {
      throw new BadRequestException('Invalid or expired verification token');
    }

    // Update user's emailVerified status
    await this.userRepository.updateEmailVerified(tokenEntity.userId, true);

    // Mark token as used
    await this.verificationTokenRepository.markAsUsed(tokenEntity.id);

    return {
      message: 'Email verified successfully. You can now log in.',
    };
  }

  /**
   * Resend email verification
   *
   * @route POST /api/auth/resend-verification
   */
  @Public()
  @Post('resend-verification')
  @Throttle({
    short: { ttl: 3600000, limit: 3 },
    medium: { ttl: 3600000, limit: 3 },
    long: { ttl: 3600000, limit: 3 },
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resend email verification link' })
  @ApiResponse({
    status: 200,
    description: 'If email exists and is unverified, verification link will be sent',
  })
  @ApiResponse({ status: 429, description: 'Too many resend requests' })
  async resendVerification(
    @Body() dto: ResendVerificationDto,
  ): Promise<SuccessResponse> {
    // Find user by email (don't reveal if user exists or verification status)
    const user = await this.userRepository.findByEmail(dto.email.toLowerCase());

    if (user && !user.emailVerified) {
      // Generate new verification token
      const verificationToken =
        await this.verificationTokenRepository.createEmailVerificationToken(user.id);

      const frontendUrl = this.configService.get<string>(
        'app.frontendUrl',
        'http://localhost:3001',
      );
      const verificationUrl = `${frontendUrl}/verify-email?token=${verificationToken}`;

      // Emit event to send verification email
      this.eventEmitter.emit('user.registered', {
        userId: user.id,
        email: user.email,
        firstName: user.firstName,
        verificationToken,
        verificationUrl,
      });

      this.logger.log(`Verification email resent for user: ${user.id}`);
    }

    // Always return success to prevent email enumeration
    return {
      message:
        'If an account with that email exists and is unverified, a verification link has been sent.',
    };
  }

  /**
   * Request password reset
   *
   * @route POST /api/auth/request-reset
   */
  @Public()
  @Post('request-reset')
  @Throttle({
    short: { ttl: 3600000, limit: 3 },
    medium: { ttl: 3600000, limit: 3 },
    long: { ttl: 3600000, limit: 3 },
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request password reset email' })
  @ApiResponse({
    status: 200,
    description: 'If email exists, reset link will be sent',
  })
  @ApiResponse({ status: 429, description: 'Too many reset requests' })
  async requestPasswordReset(
    @Body() dto: RequestPasswordResetDto,
  ): Promise<SuccessResponse> {
    // Find user by email (don't reveal if user exists)
    const user = await this.userRepository.findByEmail(dto.email.toLowerCase());

    if (user?.isActive) {
      const token = await this.verificationTokenRepository.createPasswordResetToken(
        user.id,
        1, // 1 hour expiry
      );

      const frontendUrl = this.configService.get<string>(
        'app.frontendUrl',
        'http://localhost:3001',
      );

      this.eventEmitter.emit('user.password-reset-requested', {
        userId: user.id,
        email: user.email,
        firstName: user.firstName,
        resetUrl: `${frontendUrl}/reset-password?token=${encodeURIComponent(token)}`,
      });
    }

    // Always return success to prevent email enumeration
    return {
      message:
        'If an account with that email exists, a password reset link has been sent.',
    };
  }

  /**
   * Reset password with token
   *
   * @route POST /api/auth/reset-password
   */
  @Public()
  @Post('reset-password')
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset password with token' })
  @ApiResponse({ status: 200, description: 'Password reset successfully' })
  @ApiResponse({ status: 400, description: 'Invalid or expired token' })
  async resetPassword(@Body() dto: ResetPasswordDto): Promise<SuccessResponse> {
    // Find and validate reset token
    const tokenEntity = await this.verificationTokenRepository.findValidToken(
      dto.token,
      TokenType.PASSWORD_RESET,
    );

    if (!tokenEntity) {
      throw new BadRequestException('Invalid or expired reset token');
    }

    // Hash new password
    const hashedPassword = await this.passwordService.createHashedPassword(
      dto.newPassword,
    );

    // Update user's password
    await this.userRepository.updatePassword(
      tokenEntity.userId,
      hashedPassword.hash,
    );

    // Mark token as used
    await this.verificationTokenRepository.markAsUsed(tokenEntity.id);

    // Invalidate all password reset tokens for this user
    await this.verificationTokenRepository.invalidateUserTokens(
      tokenEntity.userId,
      TokenType.PASSWORD_RESET,
    );

    const user = await this.userRepository.findById(tokenEntity.userId);
    if (user) {
      this.eventEmitter.emit('user.password-reset', {
        userId: user.id,
        email: user.email,
        firstName: user.firstName,
      });
    }

    return {
      message: 'Password reset successfully. You can now log in with your new password.',
    };
  }

  /**
   * Refresh access token
   *
   * @route POST /api/auth/refresh-token
   */
  @Public()
  @Post('refresh-token')
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refresh access token' })
  @ApiResponse({
    status: 200,
    description: 'New access token generated',
  })
  @ApiResponse({ status: 401, description: 'Invalid or expired refresh token' })
  async refreshToken(@Body() dto: RefreshTokenDto): Promise<RefreshResponse> {
    try {
      // Verify refresh token
      const payload = await this.jwtService.verifyRefreshToken(dto.refreshToken);

      // Re-read the account so suspensions and role changes made by an
      // administrator take effect at the next refresh.
      const user = await this.userRepository.findById(payload.userId);
      if (!user?.isActive) {
        throw new UnauthorizedException('Invalid or expired refresh token');
      }

      // A promotion must not turn a single-factor session into an admin session.
      if (
        payload.mfa !== true &&
        (MFA_REQUIRED_ROLES.includes(user.role) || MFA_REQUIRED_ROLES.includes(payload.role))
      ) {
        throw new UnauthorizedException('Two-factor authentication required');
      }

      // Generate new access token
      const accessToken = this.jwtService.signAccessToken({
        userId: user.id,
        email: user.email,
        role: user.role,
        ...(payload.mfa === true ? { mfa: true } : {}),
      });

      return {
        accessToken,
        expiresIn: this.jwtService.getAccessTokenExpiration(),
      };
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
  }
}
