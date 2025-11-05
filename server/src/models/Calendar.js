const mongoose = require('mongoose');

const CalendarSchema = new mongoose.Schema(
  {
    date: { type: Date, required: true },
    type: { type: String, enum: ['exam', 'leave', 'holiday', 'event'], required: true },
    title: { type: String, required: true },
    description: { type: String },
    department: { type: String },
    year: { type: String },
    classId: { type: mongoose.Schema.Types.ObjectId, ref: 'Class' },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  },
  { timestamps: true }
);

CalendarSchema.index({ date: 1 });
CalendarSchema.index({ department: 1, year: 1 });

module.exports = mongoose.models.Calendar || mongoose.model('Calendar', CalendarSchema);