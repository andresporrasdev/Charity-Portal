const User = require("../models/user");
const Role = require("../models/role");
const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");
const filterObj = require("../utils/filterObj");

// Uncomment 'getUserDataFromEventBrite' to enable pulling data from live EventBrite API. 
// Ensure that function 'saveAllUsersToDBFromMockFile' below has been commented out to prevent conflicts.  
// const getUserDataFromEventBrite = async (eventId) => {
//   try {
//     const response = await axios.get(`https://www.eventbriteapi.com/v3/events/${eventId}/orders/`, {
//       headers: {
//         Authorization: `Bearer ${process.env.EVENTBRITE_API_KEY}`,
//       },
//     });
//     const users = response.data.orders;
//     if (users && users.length > 0) {
//       return users[0];
//     } else {
//       return null;
//     }
//   } catch (error) {
//     console.error("Error fetching data from EventBrite API:", error);
//     return null;
//   }
// };

exports.updateUserStatuses = async () => {
  try {
    const currentDate = new Date();

    // find user who signed up more than a year ago and set their status to inactive
    const users = await User.find({
      created: { $lte: new Date(currentDate.getFullYear() - 1, currentDate.getMonth(), currentDate.getDate()) },
    });

    for (const user of users) {
      user.isPaid = false;
      user.isActive = false;
      await user.save();
    }

    console.log("User statuses updated successfully.");
  } catch (error) {
    console.error("Error updating user statuses:", error);
  }
};

// This function is for development and testing and mocks reading data from the EventBrite API
// Comment out 'saveAllUsersToDBFromMockFile' to prevent conflicts with 'getUserDataFromEventBrite' on a live environment to prevent conflicts. 
exports.saveAllUsersToDBFromMockFile = async () => {
  try {
    const filePath = path.join(__dirname, "../data/tempUserData.json");
    const tempUserData = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const users = tempUserData.orders;
    // const eventId = 'your_event_id_here'; // change this to your event ID
    // const users = await getUserDataFromEventBrite(eventId);
    const role = await Role.findOne({ name: "Member" });

    if (!role) {
      console.warn("Member role not found — skipping user seed.");
      return;
    }

    if (users.length > 0) {
      for (const user of users) {
        const query = User.findOne({ email: user.email }).select("+password");
        query._activeFilterDisabled = true;
        const existingUser = await query.exec();

        if (!existingUser) {
          // if user paid membership but not signed up before
          const newUser = new User({
            email: user.email,
            first_name: user.first_name,
            last_name: user.last_name,
            created: user.created,
            event_id: user.event_id,
            roles: [role._id],
            isPaid: true,
            isActive: false,
          });
          await newUser.save();
          console.log(`User with email ${user.email} has been saved.`);
        } else if (existingUser) {
          // if user exists in db then update
          if (!existingUser.isActive && !existingUser.isPaid) {
            existingUser.created = user.created;
            existingUser.event_id = user.event_id;
            existingUser.isPaid = true;
            await existingUser.save();
            if (existingUser.password) {
              // if the user has been singed up before and has a password
              existingUser.isActive = true;
              await existingUser.save();
            }
            console.log(`User with email ${user.email} has been updated.`);
          }
        }
      }
    } else {
      console.log("No users found in mock file.");
    }
  } catch (error) {
    console.error("Error saving users to DB:", error);
    throw error;
  }
};

exports.getUserInfo = async (req, res) => {
  try {
    res.status(200).json({
      status: "success",
      data: {
        user: req.user,
      },
    });
    //console.log("user:", req.user);
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Failed to fetch user info.",
    });
  }
};

exports.getAllUsers = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(0, parseInt(req.query.limit, 10) || 0);
    const skip = limit ? (page - 1) * limit : 0;

    const countQuery = User.countDocuments();
    countQuery._activeFilterDisabled = true;

    const fetchQuery = User.find().populate("roles", "name").skip(skip).limit(limit || undefined);
    fetchQuery._activeFilterDisabled = true;

    const [users, totalResults] = await Promise.all([fetchQuery.lean(), countQuery]);

    const usersWithRoleNames = users.map((user) => ({
      ...user,
      roles: user.roles.map((role) => role.name),
    }));

    const totalPages = limit ? Math.ceil(totalResults / limit) : 1;

    res.status(200).json({
      status: "success",
      results: usersWithRoleNames.length,
      totalResults,
      totalPages,
      currentPage: page,
      data: { users: usersWithRoleNames },
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Failed to fetch users.",
    });
  }
};

// Route to get users by role ID
exports.getUsersByRoleId = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.roleId)) {
      return res.status(400).json({ status: "fail", message: "Invalid role ID." });
    }
    const users = await User.find({ roles: { $in: [req.params.roleId] } }).populate("roles", "name");
    const usersWithRoleNames = users.map((user) => ({
      ...user.toObject(),
      roles: user.roles.map((role) => role.name),
    }));

    res.status(200).json({
      status: "success",
      results: usersWithRoleNames.length,
      data: { users: usersWithRoleNames },
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Failed to fetch users.",
    });
  }
};

exports.updateUser = async (req, res) => {
  // check if request data contain password
  if (req.body.password) {
    return res.status(400).json({
      status: "fail",
      message: "You can't update password using this endpoint.",
    });
  }
  //update user detail
  try {
    const filteredBody = filterObj(req.body, "roles");

    //Convert Roles to ObjectIds
    if (filteredBody.roles && Array.isArray(filteredBody.roles)) {
      filteredBody.roles = filteredBody.roles.map((role) => {
        if (mongoose.Types.ObjectId.isValid(role)) {
          return new mongoose.Types.ObjectId(role);
        } else {
          throw new Error(`Invalid ObjectId: ${role}`);
        }
      });
    }

    const updateUser = await User.findByIdAndUpdate(req.params.id, filteredBody, { runValidators: true, new: true }).select("-password");

    if (!updateUser) {
      return res.status(404).json({
        status: "fail",
        message: "No user found with that ID.",
      });
    }

    if (!updateUser.roles || updateUser.roles.length === 0) {
      return res.status(400).json({
        status: "role-fail",
        message: "User must have at least one role.",
      });
    }

    res.status(200).json({
      status: "success",
      data: {
        user: updateUser,
      },
    });
  } catch (error) {
    console.error("Error updating user:", error);
    res.status(500).json({
      status: "error",
      message: "Failed to update user.",
    });
  }
};

exports.deleteUser = async (req, res, next) => {
  try {
    await User.findByIdAndUpdate(req.params.id, { isActive: false, $unset: { password: 1 } });
    res.status(204).json({
      status: "success",
      data: null,
      message: "User deleted successfully.",
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Failed to delete user.",
    });
  }
};
