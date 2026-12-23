const request = require("supertest");
const app = require("../../app");
const jwt = require("jsonwebtoken");
const { connect, close, clear } = require("../helpers/testDb");
const User = require("../../models/user");
const Role = require("../../models/role");
const Otp = require("../../models/otp");
const { encryptPassword } = require("../../utils/encryption");
const { sendEmail } = require("../../utils/email");

jest.mock("../../utils/email", () => ({
  sendEmail: jest.fn().mockResolvedValue([]),
  sendEmailWithImageAttachment: jest.fn().mockResolvedValue(undefined),
}));

const ADMIN = "admin@test.com";
const NEW_MEMBER = "new@test.com";
const OLD_PASSWORD = "OldPass123!";
const NEW_PASSWORD = "NewPass123!";
const CODE = "123456";

// A token issued `secondsAgo`, because token times are only accurate to one second
const tokenFor = (email, secondsAgo = 0) =>
  jwt.sign({ email, iat: Math.floor(Date.now() / 1000) - secondsAgo }, process.env.SECRET_STR, { expiresIn: "1h" });

const login = (email, password) => request(app).post("/api/auth/login").send({ email, password });
const signup = (body) => request(app).post("/api/auth/signup").send(body);

beforeAll(connect);
afterAll(close);

beforeEach(async () => {
  await clear();
  const role = await Role.create({ name: "Administrator" });
  await User.create({ email: ADMIN, password: await encryptPassword(OLD_PASSWORD), roles: [role._id] });
  // Paid for a membership but has not chosen a password yet
  await User.create({ email: NEW_MEMBER, isActive: false, roles: [role._id] });
});

describe("sign-up needs the emailed code", () => {
  it("rejects a sign-up without a code", async () => {
    const res = await signup({ email: NEW_MEMBER, password: NEW_PASSWORD });
    expect(res.status).toBe(400);
    expect((await login(NEW_MEMBER, NEW_PASSWORD)).status).not.toBe(200);
  });

  it("rejects a wrong code and a code sent to someone else", async () => {
    await Otp.create({ email: "attacker@test.com", otp: CODE });
    expect((await signup({ email: NEW_MEMBER, password: NEW_PASSWORD, otp: "000000" })).status).toBe(400);
    expect((await signup({ email: NEW_MEMBER, password: NEW_PASSWORD, otp: CODE })).status).toBe(400);
    expect((await login(NEW_MEMBER, NEW_PASSWORD)).status).not.toBe(200);
  });

  it("completes the real flow: request, verify, sign up, log in", async () => {
    await request(app).post("/api/otp/send-otp").send({ email: NEW_MEMBER, source: "register" }).expect(200);
    const { otp } = await Otp.findOne({ email: NEW_MEMBER });
    await request(app).post("/api/otp/verify-otp").send({ email: NEW_MEMBER, otp }).expect(200);

    await signup({ email: NEW_MEMBER, password: NEW_PASSWORD, otp }).expect(200);
    await login(NEW_MEMBER, NEW_PASSWORD).expect(200);
    expect(await Otp.countDocuments({ email: NEW_MEMBER })).toBe(0);
  });

  it("never replaces an existing password, even with a valid code", async () => {
    await Otp.create({ email: ADMIN, otp: CODE });
    expect((await signup({ email: ADMIN, password: NEW_PASSWORD, otp: CODE })).status).toBe(400);
    await login(ADMIN, OLD_PASSWORD).expect(200);
  });
});

describe("password hashes stay on the server", () => {
  const expectNoSecrets = (res) => {
    const body = JSON.stringify(res.body);
    expect(body).not.toContain("$2b$");
    expect(body).not.toContain("passwordResetToken");
  };

  it.each(["register", "volunteer"])("send-otp returns no user record (%s)", async (source) => {
    const res = await request(app).post("/api/otp/send-otp").send({ email: ADMIN, source });
    expect(res.status).toBe(400);
    expect(res.body.data).toBeUndefined();
    expectNoSecrets(res);
  });

  it("sign-up returns no user record", async () => {
    await Otp.create({ email: NEW_MEMBER, otp: CODE });
    const res = await signup({ email: NEW_MEMBER, password: NEW_PASSWORD, otp: CODE });
    expect(res.status).toBe(200);
    expectNoSecrets(res);
  });

  it("userinfo and the admin member lists leave out secrets", async () => {
    await request(app).post("/api/auth/forgetPassword").send({ email: ADMIN }).expect(200);
    const role = await Role.findOne({ name: "Administrator" });
    for (const path of ["userinfo", "getAllUsers", `getUsersByRoleId/${role._id}`]) {
      const res = await request(app).get(`/api/user/${path}`).set("Authorization", `Bearer ${tokenFor(ADMIN)}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).toContain(ADMIN);
      expectNoSecrets(res);
    }
  });
});

describe("auth endpoints accept only text", () => {
  const query = { $gt: "" }; // matches any value if it reaches MongoDB

  it.each([
    ["post", "/api/auth/login", { email: query, password: OLD_PASSWORD }],
    ["post", "/api/auth/signup", { email: query, password: NEW_PASSWORD, otp: CODE }],
    ["post", "/api/auth/signup", { email: NEW_MEMBER, password: NEW_PASSWORD, otp: query }],
    ["post", "/api/auth/forgetPassword", { email: query }],
    ["patch", "/api/auth/resetPassword/some-token", { password: query }],
    ["post", "/api/otp/send-otp", { email: query, source: "register" }],
    ["post", "/api/otp/verify-otp", { email: query, otp: CODE }],
    ["post", "/api/otp/verify-otp", { email: NEW_MEMBER, otp: [CODE] }],
  ])("%s %s rejects %j", async (method, url, body) => {
    await Otp.create({ email: NEW_MEMBER, otp: CODE });
    sendEmail.mockClear();
    const res = await request(app)[method](url).send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/^Required as text/);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe("a password change ends old logins", () => {
  const userinfo = (token) => request(app).get("/api/user/userinfo").set("Authorization", `Bearer ${token}`);

  it("after sign-up", async () => {
    await User.updateOne({ email: NEW_MEMBER }, { isActive: true });
    const oldToken = tokenFor(NEW_MEMBER, 60);
    await userinfo(oldToken).expect(200);

    await Otp.create({ email: NEW_MEMBER, otp: CODE });
    await signup({ email: NEW_MEMBER, password: NEW_PASSWORD, otp: CODE }).expect(200);
    await userinfo(oldToken).expect(401);
  });

  it("after a password reset, whose link works only once", async () => {
    await User.updateOne({ email: ADMIN }, { $unset: { passwordChangedAt: 1 } });
    const oldToken = tokenFor(ADMIN, 60);
    await userinfo(oldToken).expect(200);

    sendEmail.mockClear();
    await request(app).post("/api/auth/forgetPassword").send({ email: ADMIN }).expect(200);
    const resetToken = sendEmail.mock.calls[0][0].text.match(/reset-password\/(\w+)/)[1];
    const reset = () => request(app).patch(`/api/auth/resetPassword/${resetToken}`).send({ password: NEW_PASSWORD });

    const res = await reset();
    expect(res.status).toBe(200);
    await userinfo(oldToken).expect(401);
    await userinfo(res.body.token).expect(200);
    await login(ADMIN, NEW_PASSWORD).expect(200);
    await reset().expect(400);
  });
});
