import User from "../models/User.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import {
  generateAccessToken,
  generateRefreshToken,
  getTokenExpiryConfig,
} from "../utils/generateTokens.js";
import {
  setAuthCookies,
  clearAuthCookies,
  REFRESH_TOKEN_COOKIE,
} from "../utils/cookieAuth.js";
import {
  saveRefreshToken,
  verifyStoredRefreshToken,
  revokeRefreshToken,
} from "../utils/refreshTokenStore.js";
import { deliverMail, frontendBaseUrl } from "../utils/deliverMail.js";
import { validatePassword } from "../utils/passwordValidation.js";
import {
  clearLoginFailures,
  recordLoginFailure,
} from "../middlewares/loginRateLimit.js";
import { sendError } from "../utils/apiError.js";
import {
  attachLoginToken,
  hashToken,
  sendMagicLoginEmail,
} from "../utils/magicLogin.js";

const buildAuthUser = (user) => ({
  id: user._id,
  name: user.name,
  email: user.email,
  role: user.role,
  canAccessRecordings: Boolean(user.canAccessRecordings),
});

const issueAuthSession = async (res, user) => {
  const accessToken = generateAccessToken(user);
  const refreshToken = generateRefreshToken(user);
  const expiry = getTokenExpiryConfig();

  await saveRefreshToken(user._id, refreshToken);
  setAuthCookies(res, accessToken, refreshToken);

  return {
    msg: "Login successful",
    accessToken,
    // Returned for Meet add-on iframe (3P cookies blocked); cookies still set for top-level app
    refreshToken,
    role: user.role,
    expiresIn: expiry.accessTokenExpiresIn,
    refreshExpiresIn: expiry.refreshTokenExpiresIn,
    user: buildAuthUser(user),
  };
};

export const register = async (_req, res) => {
  return sendError(
    res,
    403,
    "Direct registration is disabled. Use /api/users/register and wait for admin approval.",
    { code: "REGISTRATION_DISABLED" }
  );
};

export const login = async (req, res) => {
  try {
    const { email, password } = req.body;
    const rateLimitKey = res.locals.loginRateLimitKey;
    const normalizedEmail = String(email || "").trim().toLowerCase();

    // Case-insensitive match so mixed-case stored emails still login
    const escaped = normalizedEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const user = await User.findOne({
      email: { $regex: `^${escaped}$`, $options: "i" },
    }).select("name email password role canAccessRecordings");

    if (!user) {
      recordLoginFailure(rateLimitKey);
      return sendError(res, 401, "Invalid email or password", { code: "INVALID_CREDENTIALS" });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      recordLoginFailure(rateLimitKey);
      return sendError(res, 401, "Invalid email or password", { code: "INVALID_CREDENTIALS" });
    }

    clearAuthCookies(res);
    const sessionData = await issueAuthSession(res, user);
    clearLoginFailures(rateLimitKey);
    res.json(sessionData);

  } catch (error) {
    res.status(500).json({ msg: error.message });
  }
};

export const getMe = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ msg: "User not found" });
    }
    res.json({
      user: buildAuthUser(user),
      role: user.role,
    });
  } catch (error) {
    res.status(500).json({ msg: error.message });
  }
};

export const refreshAccessToken = async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const headerToken = authHeader && authHeader.startsWith("Bearer ") ? authHeader.split(" ")[1] : null;
    const refreshToken =
      req.cookies?.[REFRESH_TOKEN_COOKIE] || req.body?.refreshToken || headerToken;

    if (!refreshToken) {
      clearAuthCookies(res);
      return res.status(401).json({ msg: "Refresh token required" });
    }

    let decoded;
    try {
      decoded = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_SECRET);
    } catch (error) {
      clearAuthCookies(res);
      if (error.name === "TokenExpiredError") {
        return res.status(401).json({ msg: "Refresh token expired" });
      }
      return res.status(401).json({ msg: "Invalid refresh token" });
    }

    const user = await User.findById(decoded.id);
    if (!user) {
      clearAuthCookies(res);
      return res.status(401).json({ msg: "User not found" });
    }

    const isValid = await verifyStoredRefreshToken(user._id, refreshToken);
    if (!isValid) {
      await revokeRefreshToken(user._id);
      clearAuthCookies(res);
      return res.status(401).json({ msg: "Invalid or revoked refresh token" });
    }

    const newAccessToken = generateAccessToken(user);
    const newRefreshToken = generateRefreshToken(user);
    const expiry = getTokenExpiryConfig();

    await saveRefreshToken(user._id, newRefreshToken);
    setAuthCookies(res, newAccessToken, newRefreshToken);

    res.json({
      msg: "Token refreshed",
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      role: user.role,
      expiresIn: expiry.accessTokenExpiresIn,
      refreshExpiresIn: expiry.refreshTokenExpiresIn,
      user: buildAuthUser(user),
    });
  } catch (error) {
    res.status(500).json({ msg: error.message });
  }
};

export const logout = async (req, res) => {
  try {
    const refreshToken =
      req.cookies?.[REFRESH_TOKEN_COOKIE] || req.body?.refreshToken;

    if (refreshToken) {
      try {
        const decoded = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_SECRET);
        await revokeRefreshToken(decoded.id);
      } catch {
        // Ignore invalid/expired tokens during logout.
      }
    }

    clearAuthCookies(res);
    res.json({ msg: "Logged out successfully" });
  } catch (error) {
    res.status(500).json({ msg: error.message });
  }
};

export const forgotPassword = async (req, res) => {
  const { email } = req.body;

  const user = await User.findOne({ email });
  if (!user || user.role === "admin") {
    // security: don't reveal if email exists
    return res.json({ msg: "If user exists, reset link sent" });
  }

  const resetToken = crypto.randomBytes(32).toString("hex");
  const hashedToken = crypto
    .createHash("sha256")
    .update(resetToken)
    .digest("hex");

  user.resetPasswordToken = hashedToken;
  user.resetPasswordExpires = Date.now() + 15 * 60 * 1000; // 15 mins
  await user.save();

  const resetLink = `${frontendBaseUrl()}/reset-password/${resetToken}`;

  const message = `
    <!DOCTYPE html>

<html>
<head>
  <meta charset="UTF-8" />
  <title>Password Reset</title>
</head>
<body style="margin:0; padding:0; background:#f4f6f8; font-family:Arial, sans-serif;">

  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8; padding:20px;">
    <tr>
      <td align="center">
    <table width="500" cellpadding="0" cellspacing="0" style="background:#ffffff; border-radius:10px; overflow:hidden; box-shadow:0 4px 10px rgba(0,0,0,0.05);">

      <!-- Header -->
      <tr>
        <td style="background:#4f46e5; padding:20px; text-align:center; color:#ffffff;">
          <h2 style="margin:0;">🔐 Password Reset</h2>
        </td>
      </tr>

      <!-- Body -->
      <tr>
        <td style="padding:30px; color:#333;">
          <h3 style="margin-top:0;">Reset your password</h3>
          <p>You requested to reset your password. Click the button below to continue.</p>

          <p style="text-align:center; margin:30px 0;">
            <a href="${resetLink}" clicktracking="off"
              style="background:#4f46e5; color:#ffffff; padding:12px 24px; text-decoration:none; border-radius:6px; font-weight:bold; display:inline-block;">
              Reset Password
            </a>
          </p>

          <p style="font-size:14px; color:#666;">
            ⏳ This link is valid for <b>15 minutes</b>.
          </p>

          <p style="font-size:14px; color:#666;">
            If you didn’t request this, you can safely ignore this email.
          </p>

          <hr style="border:none; border-top:1px solid #eee; margin:20px 0;" />

          <p style="font-size:12px; color:#999;">
            If the button doesn’t work, copy and paste this link into your browser:
          </p>
          <p style="font-size:12px; word-break:break-all; color:#4f46e5;">
            ${resetLink}
          </p>
        </td>
      </tr>

      <!-- Footer -->
      <tr>
        <td style="background:#f9fafb; padding:15px; text-align:center; font-size:12px; color:#999;">
          © ${new Date().getFullYear()} Your App. All rights reserved.
        </td>
      </tr>

    </table>

  </td>
</tr>
  </table>

</body>
</html>

  `;

  try {
    await deliverMail({
      email: user.email,
      subject: "Password Reset Request",
      html: message,
      text: `Reset your password: ${resetLink}`,
      senderName: "ProgZ Academy",
    });

    res.json({ msg: "Password reset link sent" });
  } catch (error) {
    console.error("Email send error:", error?.message || error);
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    await user.save();

    return res.status(500).json({
      msg: "Email could not be sent",
      error: error?.message || "Mail provider error",
    });
  }

};


export const resetPassword = async (req, res) => {
  const { token } = req.params;
  const { password } = req.body;

  const passwordCheck = validatePassword(password);
  if (!passwordCheck.ok) {
    return res.status(400).json({ msg: passwordCheck.message });
  }

  const hashedToken = crypto
    .createHash("sha256")
    .update(token)
    .digest("hex");

  const user = await User.findOne({
    resetPasswordToken: hashedToken,
    resetPasswordExpires: { $gt: Date.now() },
  });

  if (!user)
    return res.status(400).json({ msg: "Invalid or expired token" });

  user.password = await bcrypt.hash(password, 10);
  user.resetPasswordToken = undefined;
  user.resetPasswordExpires = undefined;
  user.refreshTokenHash = undefined;
  user.refreshTokenExpires = undefined;

  await user.save();

  res.json({ msg: "Password reset successful" });
};

/**
 * Passwordless login: email a one-time magic link (students/trainers).
 * Always returns a generic success message to avoid account enumeration.
 */
export const requestMagicLogin = async (req, res) => {
  const { email } = req.body;
  const normalizedEmail = String(email || "").trim().toLowerCase();

  try {
    const user = await User.findOne({ email: normalizedEmail });
    if (user && user.role !== "admin") {
      const rawToken = attachLoginToken(user, 15 * 60 * 1000);
      await user.save();
      try {
        await sendMagicLoginEmail({ user, rawToken });
      } catch (mailErr) {
        console.error("Magic login email error:", mailErr);
        user.loginToken = undefined;
        user.loginTokenExpires = undefined;
        await user.save();
        return res.status(500).json({ msg: "Email could not be sent" });
      }
    }
    return res.json({
      msg: "If an account exists for that email, a login link has been sent.",
    });
  } catch (error) {
    return res.status(500).json({ msg: error.message });
  }
};

/**
 * Consume a one-time magic login token and issue an auth session.
 */
export const verifyMagicLogin = async (req, res) => {
  try {
    const { token } = req.params;
    const rateLimitKey = res.locals.loginRateLimitKey;
    const hashedToken = hashToken(token);

    const user = await User.findOne({
      loginToken: hashedToken,
      loginTokenExpires: { $gt: Date.now() },
    });

    if (!user) {
      recordLoginFailure(rateLimitKey);
      return sendError(res, 400, "Invalid or expired login link", {
        code: "INVALID_MAGIC_LINK",
      });
    }

    user.loginToken = undefined;
    user.loginTokenExpires = undefined;
    await user.save();

    clearAuthCookies(res);
    const sessionData = await issueAuthSession(res, user);
    clearLoginFailures(rateLimitKey);
    res.json({
      ...sessionData,
      msg: "Login successful",
    });
  } catch (error) {
    res.status(500).json({ msg: error.message });
  }
};
