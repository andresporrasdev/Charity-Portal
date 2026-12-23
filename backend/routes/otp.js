const express = require("express");
const otpController = require("../controllers/otpController");
const requireText = require("../utils/requireText");
const router = express.Router();

router.post("/send-otp", requireText("email", "source"), otpController.sendOtp);

router.post("/verify-otp", requireText("email", "otp"), otpController.verifyOtp);
module.exports = router;
