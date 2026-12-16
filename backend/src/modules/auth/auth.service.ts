import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { SignOptions } from "jsonwebtoken";
import { env } from "../../config/env";
import { AppError } from "../../shared/errors/AppError";
import type { LoginInput, RefreshTokenInput } from "./auth.schemas";
import { authRepository } from "./auth.repository";
import type { AuditContext } from "../audit/audit.service";
import { auditService } from "../audit/audit.service";
import { resolveShiftGroupScope, toShiftGroupAccess, withShiftGroupRestriction } from "../shifts/shiftGroupAccess";

function signAccessToken(payload: { sub: string; email: string; role: string }) {
  const options: SignOptions = { expiresIn: env.JWT_ACCESS_EXPIRES_IN as SignOptions["expiresIn"] };
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, options);
}

function signRefreshToken(payload: { sub: string; email: string; role: string; tokenUse: "refresh"; refreshTokenVersion: number }) {
  const options: SignOptions = { expiresIn: env.JWT_REFRESH_EXPIRES_IN as SignOptions["expiresIn"] };
  return jwt.sign(payload, env.JWT_REFRESH_SECRET, options);
}

function issueTokens(user: { id: string; email: string; role: string; refreshTokenVersion: number }) {
  return {
    accessToken: signAccessToken({ sub: user.id, email: user.email, role: user.role }),
    refreshToken: signRefreshToken({
      sub: user.id,
      email: user.email,
      role: user.role,
      tokenUse: "refresh",
      refreshTokenVersion: user.refreshTokenVersion,
    }),
  };
}

type PublicUser = NonNullable<Awaited<ReturnType<typeof authRepository.findActivePublicById>>>;
const currentUserCache = new Map<string, { user: PublicUser; expiresAt: number }>();
const currentUserCacheTtlMs = Number(process.env.AUTH_USER_CACHE_MS || 5_000);

export function invalidateCurrentUserCache(userId?: string | null) {
  if (userId) {
    currentUserCache.delete(userId);
    return;
  }
  currentUserCache.clear();
}

export const authService = {
  async login(input: LoginInput, audit?: AuditContext) {
    const email = input.email.toLowerCase().trim();
    const user = await authRepository.findByEmailWithPassword(email);

    if (!user || user.status !== "ACTIVO") {
      await auditService.register({
        ...audit,
        userId: null,
        action: "LOGIN",
        entity: "User",
        entityId: null,
        description: `Intento de inicio de sesion fallido para ${email}.`,
      });
      throw new AppError("Invalid email or password", 401, "INVALID_CREDENTIALS");
    }

    const validPassword = await bcrypt.compare(input.password, user.passwordHash);
    if (!validPassword) {
      await auditService.register({
        ...audit,
        userId: null,
        action: "LOGIN",
        entity: "User",
        entityId: user.id,
        description: `Intento de inicio de sesion fallido para ${email}.`,
      });
      throw new AppError("Invalid email or password", 401, "INVALID_CREDENTIALS");
    }

    const tokens = issueTokens(user);
    const { passwordHash: _passwordHash, refreshTokenVersion: _refreshTokenVersion, ...safeUser } = user;
    // R8.4: alcance por grupo de turnos para la UI (no es autoridad).
    const shiftGroupAccess = toShiftGroupAccess(await resolveShiftGroupScope(await withShiftGroupRestriction(user)));

    await auditService.register({
      ...audit,
      userId: user.id,
      action: "LOGIN",
      entity: "User",
      entityId: user.id,
      description: "Inicio de sesion exitoso.",
    });

    return { user: { ...safeUser, shiftGroupAccess }, ...tokens };
  },

  async refresh(input: RefreshTokenInput) {
    try {
      const payload = jwt.verify(input.refreshToken, env.JWT_REFRESH_SECRET) as {
        sub?: string;
        email?: string;
        role?: string;
        tokenUse?: string;
        refreshTokenVersion?: number;
      };

      if (!payload.sub || payload.tokenUse !== "refresh") {
        throw new AppError("Invalid refresh token", 401, "INVALID_REFRESH_TOKEN");
      }

      const user = await authRepository.findActiveWithRefreshVersionById(payload.sub);
      if (!user || user.status !== "ACTIVO") {
        throw new AppError("Authenticated user is no longer active", 401, "USER_INACTIVE");
      }
      if (
        typeof payload.refreshTokenVersion !== "number"
        || payload.refreshTokenVersion !== user.refreshTokenVersion
      ) {
        throw new AppError("Invalid refresh token", 401, "INVALID_REFRESH_TOKEN");
      }

      const { refreshTokenVersion: _refreshTokenVersion, ...safeUser } = user;
      const shiftGroupAccess = toShiftGroupAccess(await resolveShiftGroupScope(await withShiftGroupRestriction(user)));
      return { user: { ...safeUser, shiftGroupAccess }, ...issueTokens(user) };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("Invalid refresh token", 401, "INVALID_REFRESH_TOKEN");
    }
  },

  async logout(userId: string, audit?: AuditContext) {
    await authRepository.incrementRefreshTokenVersion(userId);
    invalidateCurrentUserCache(userId);
    await auditService.register({
      ...audit,
      userId,
      action: "UPDATE",
      entity: "User",
      entityId: userId,
      description: "Cierre de sesion exitoso.",
    });
    return { success: true };
  },

  async getCurrentUser(id: string) {
    const cached = currentUserCache.get(id);
    if (cached && cached.expiresAt > Date.now()) return cached.user;

    const user = await authRepository.findActivePublicById(id);

    if (!user || user.status !== "ACTIVO") {
      throw new AppError("Authenticated user is no longer active", 401, "USER_INACTIVE");
    }

    currentUserCache.set(id, { user, expiresAt: Date.now() + currentUserCacheTtlMs });
    return user;
  },
};
