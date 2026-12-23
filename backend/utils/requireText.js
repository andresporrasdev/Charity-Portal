/**
 * Middleware: rejects the request unless every named body field is non-empty text.
 *
 * JSON bodies can contain objects, so without this check a value such as
 * { "$gt": "" } would reach MongoDB as a query operator and match any user.
 */
const { sendFail } = require("./apiResponse");

const requireText = (...fields) => (req, res, next) => {
  const isValid = fields.every((field) => typeof req.body?.[field] === "string" && req.body[field] !== "");
  if (!isValid) return sendFail(res, 400, `Required as text: ${fields.join(", ")}.`);
  next();
};

module.exports = requireText;
