const mongoose = require('mongoose');

const TeacherSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true },
    department: { type: String, required: true },
    assignedYear: { type: String, required: true },
    isClassTeacher: { type: Boolean, default: false },
    staffId: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    passwordHash: { type: String },
    photoUrl: { type: String },
    faceId: { type: String },
    faceEmbedding: { type: [Number], default: undefined },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    // Realtime Staff Finder fields
    presenceStatus: { type: String, enum: ['in_class', 'in_lab', 'in_office', 'offline'], default: 'offline' },
    lastUpdated: { type: Date },
    location: {
      latitude: { type: Number },
      longitude: { type: Number },
    },
    room: { type: String },
    classId: { type: mongoose.Schema.Types.ObjectId, ref: 'Class' },
  },
  { timestamps: true }
);

module.exports = mongoose.models.Teacher || mongoose.model('Teacher', TeacherSchema);