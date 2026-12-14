// db.js - ملف الاتصال بـ MongoDB
const mongoose = require('mongoose');

const MONGO_URL =
  process.env.MONGO_URL ||
  "mongodb+srv://freesudan2099_db_user:j7xE7xW9@cluster0.4cagf2n.mongodb.net/tiktok_clone?retryWrites=true&w=majority";

async function connectDB() {
  try {
    await mongoose.connect(MONGO_URL);
    console.log("تم الاتصال بقاعدة البيانات ✅");
  } catch (err) {
    console.error("فشل الاتصال:", err);
    process.exit(1);
  }
}

module.exports = connectDB;
