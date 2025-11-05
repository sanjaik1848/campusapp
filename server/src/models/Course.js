const mongoose = require('mongoose');

const CourseSchema = new mongoose.Schema(
  {
    courseName: { type: String, required: true },
    subjectCode: { type: String, required: true },
    credits: { type: Number, default: 0 },
    linkedFaculty: { type: mongoose.Schema.Types.ObjectId, ref: 'Teacher' },
    syllabusUrl: { type: String },
    classId: { type: mongoose.Schema.Types.ObjectId, ref: 'Class', required: true },
  },
  { timestamps: true }
);

module.exports = mongoose.models.Course || mongoose.model('Course', CourseSchema);