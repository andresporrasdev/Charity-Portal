const User = require("../models/user");
const Otp = require("../models/otp");
const jwt = require("jsonwebtoken");
const util = require("util");
const crypto = require("crypto");
const { sendEmail } = require("./../utils/email");
const { encryptPassword } = require("../utils/encryption");
const serverBaseUrl = process.env.SERVER_BASE_URL;

/**
 * Validates if a redirect URL is safe
 * Only allows relative paths starting with '/'
 * Rejects external URLs, javascript:, data:, and other dangerous protocols
 * 
 * @param {string} url - The URL to validate
 * @returns {string} - Safe redirect URL or '/' as fallback
 */
const getSafeRedirectUrl = (url) => {
  // Return default if null, undefined, or empty
  if (!url || typeof url !== 'string' || url.trim() === '') {
    return '/';
  }

  const trimmedUrl = url.trim();

  // Only allow relative paths starting with '/' and not '//'
  if (trimmedUrl.startsWith('/') && !trimmedUrl.startsWith('//')) {
    // Reject paths with protocol-like patterns
    if (trimmedUrl.includes('://')) {
      return '/';
    }
    // Reject paths with dangerous protocol patterns
    if (/^(javascript|data|vbscript|file):/i.test(trimmedUrl)) {
      return '/';
    }
    return trimmedUrl;
  }

  // Reject all absolute URLs (external URLs are not allowed)
  return '/';
};

const signToken = (email) => {
  return jwt.sign({ email, iat: Math.floor(Date.now() / 1000) }, process.env.SECRET_STR, {
    // payload, secret string
    expiresIn: process.env.LOGIN_EXPIRE,
  });
};

exports.signup = async (req, res) => {
  const { email, password, otp } = req.body;
  if (password.length < 6)
    return res.status(400).json({ status: "fail", message: "Password must be at least 6 characters." });
  try {
    const query = User.findOne({ email }).select("+password");
    query._activeFilterDisabled = true;
    const existingUser = await query.exec();

    if (!existingUser) {
      return res.status(404).json({
        status: "fail",
        message: "User not found.",
      });
    }

    // Sign-up only sets a first password. Changing one goes through the reset email.
    if (existingUser.password) {
      return res.status(400).json({
        status: "fail",
        message: "User already exists. Please login with your credential.",
      });
    }

    // The code proves that this person can read the account's email.
    // Finding and deleting it in one step means it can't be used for a second sign-up.
    const otpRecord = await Otp.findOneAndDelete({ email, otp });
    if (!otpRecord) {
      return res.status(400).json({
        status: "fail",
        message: "The verification code is wrong or has expired. Please request a new one.",
      });
    }

    const encryptedPassword = await encryptPassword(password);

    existingUser.isActive = true;
    existingUser.password = encryptedPassword;
    await existingUser.save();

    return res.status(200).json({
      status: "success",
      message: "Member's password saved successfully.",
      redirectUrl: getSafeRedirectUrl("/login"),
    });
  } catch (error) {
    console.error("Error saving member:", error);
    res.status(500).json({ message: "Internal server error." });
  }
};

exports.login = async (req, res) => {
  const { email, password } = req.body;

  try {
    //const existingUser = await User.findOne({ email });
    const query = User.findOne({ email }).select("+password");
    query._activeFilterDisabled = true;
    const existingUser = await query.exec();

    if (!existingUser) {
      // user didn't buy membership, so doesn't exist in db
      return res.status(401).json({
        status: "fail",
        message: "User doesn't exist. Please purchase a membership and sign up.",
        link: "/membership",
      });
    }

    // Check if the user has a password before comparing
    if (existingUser.password) {
      const passwordMatch = await existingUser.comparePassword(password);
      if (!passwordMatch) {
        return res.status(401).json({
          status: "fail",
          message: "Password doesn't match. Please try again.",
        });
      }

      if (!existingUser.isActive && !existingUser.isPaid) {
        return res.status(403).json({
          status: "fail",
          message: "Your membership is expired. Please renew your membership to login.",
          link: "/membership",
        });
      }
    } else {
      return res.status(403).json({
        status: "fail",
        message: "You already paid for our membership. Please sign up before logging in.",
      });
    }

    const token = signToken(email);

    const user = existingUser.toObject();
    delete user.password;

    return res.status(200).json({
      status: "success",
      message: "Login successful",
      token,
      existingUser: user,
      redirectUrl: getSafeRedirectUrl("/"),
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ message: "Internal server error.", error: error.message });
  }
};

exports.protect = async (req, res, next) => {
  //1. read the token & check if it exist
  let token;

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer")) {
    token = authHeader.split(" ")[1];
  }

  if (!token) {
    return res.status(401).json({
      status: "fail",
      message: "The token doesn't exist.",
    });
  }

  try {
    //2. validate the token
    const decodedToken = await util.promisify(jwt.verify)(token, process.env.SECRET_STR);

    //3. If the user exists
    const user = await User.findOne({ email: decodedToken.email });
    //await User.findById(decodedToken.id);

    if (!user) {
      return res.status(401).json({
        status: "fail",
        message: "The user with the given token doesn't exist.",
      });
    }

    const isPasswordChanged = await user.isPasswordChanged(decodedToken.iat);

    //4. If the user changed password after the token was issued
    if (isPasswordChanged) {
      return res.status(401).json({
        status: "fail",
        message: "The password has been changed recently. Please login again.",
      });
    }
    //5. allow user to access route
    req.user = user;
    next();
  } catch (error) {
    if (error.name === "TokenExpiredError") {
      return res.status(401).json({
        status: "fail",
        message: "Token expired. Please login again.",
      });
    }

    return res.status(401).json({
      status: "fail",
      message: "Invalid token.",
    });
  }
};

exports.restrict = (...allowedRoles) => {
  return async (req, res, next) => {
    const user = await User.findById(req.user._id).populate("roles", "name");
    const roleNames = user.roles.map((role) => role.name);

    //console.log("roleNames:", roleNames);

    const hasPermission = allowedRoles.some((role) => roleNames.includes(role));

    if (!hasPermission) {
      return res.status(403).json({
        status: "fail",
        message: "You don't have permission to perform this action",
      });
    }
    next();
  };
};

exports.forgetPassword = async (req, res, next) => {
  //Remember, a pre-find middleware in the userSchema applies an isActive filter to all find queries,
  //unless _activeFilterDisabled is set to true.
  const user = await User.findOne({ email: req.body.email });

  //we don't want to send the reset password link to the user who is not active
  if (!user) {
    return res.status(401).json({
      status: "fail",
      message: "The user with the given email doesn't exist.",
    });
  }
  //2. create a random reset token
  const resetToken = user.createResetPasswordToken();

  await user.save({ validateBeforeSave: false });

  //3. send the token back to the user email
  const clientPort = process.env.CLIENT_PORT;
  const resetUrl = clientPort
    ? `${serverBaseUrl}:${clientPort}/reset-password/${resetToken}`
    : `${serverBaseUrl}/reset-password/${resetToken}`;
  const message = `We have received a password reset request. Please use the below link to reset password\n\n${resetUrl}\n\nThis reset password link will be valid only for 10 minutes.`;

  try {
    await sendEmail({
      email: user.email,
      subject: "Password change request received",
      text: message,
    });

    return res.status(200).json({
      status: "success",
      message: "Password reset link send to the user email",
    });
  } catch (error) {
    console.error("Error sending reset password email:", error);
    user.passwordResetToken = undefined;
    user.passwordResetTokenExpire = undefined;
    user.save({ validateBeforeSave: false });

    return res.status(500).json({
      status: "fail",
      message: "There was an error sending password reset email. Please try again later.",
    });
  }
};

exports.resetPassword = async (req, res, next) => {
  //1. If the user exixsts with the given token and token is not expired
  const token = crypto.createHash("sha256").update(req.params.token).digest("hex");
  const user = await User.findOne({ passwordResetToken: token, passwordResetTokenExpire: { $gt: Date.now() } }).select(
    "+passwordResetToken +passwordResetTokenExpire"
  );

  if (!user) {
    return res.status(400).json({
      status: "fail",
      message: "Token is invalid or has expired",
    });
  }

  if (req.body.password.length < 6)
    return res.status(400).json({ status: "fail", message: "Password must be at least 6 characters." });

  const encryptedPassword = await encryptPassword(req.body.password);

  user.password = encryptedPassword;
  user.passwordResetToken = undefined;
  user.passwordResetTokenExpire = undefined;
  await user.save();

  const email = user.email;
  const loginToken = signToken(email);

  return res.status(200).json({
    status: "success",
    message: "Your password changed successfully!",
    token: loginToken,
    redirectUrl: getSafeRedirectUrl("/login"),
  });
};
