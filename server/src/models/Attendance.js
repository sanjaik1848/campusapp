const mongoose = require('mongoose');

const AttendanceSchema = new mongoose.Schema(
  {
    classId: { type: mongoose.Schema.Types.ObjectId, ref: 'Class', required: true },
    studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', required: true },
    date: { type: Date, required: true },
    period: { type: String },
    status: { type: String, enum: ['present', 'absent', 'late', 'excused'], required: true },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Teacher' },
    notes: { type: String },
  },
  { timestamps: true }
);

module.exports = mongoose.models.Attendance || mongoose.model('Attendance', AttendanceSchema);