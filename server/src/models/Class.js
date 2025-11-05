const mongoose = require('mongoose');

const GeofenceSchema = new mongoose.Schema(
  {
    latitude: { type: Number },
    longitude: { type: Number },
    radius: { type: Number }, // meters
  },
  { _id: false }
);

const ClassSchema = new mongoose.Schema(
  {
    name: { type: String }, // e.g., CSE-3A
    department: { type: String, required: true },
    year: { type: String, required: true },
    section: { type: String, required: true },
    semester: { type: String },
    code: { type: String, unique: true },
    room: { type: String },
    ipAddress: { type: String },
    geofence: { type: GeofenceSchema },
    requireFace: { type: Boolean, default: false },
    classTeacher: { type: mongoose.Schema.Types.ObjectId, ref: 'Teacher' },
    staffAssigned: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Teacher' }],
    studentIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Student' }],
    courses: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Course' }],
  },
  { timestamps: true }
);

module.exports = mongoose.models.Class || mongoose.model('Class', ClassSchema);