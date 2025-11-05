const mongoose = require('mongoose');

const StudentSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true },
    department: { type: String, required: true },
    year: { type: String, required: true },
    section: { type: String, required: true },
    rollNumber: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    passwordHash: { type: String },
    photoUrl: { type: String },
    faceId: { type: String },
    // Deterministic 128-dim embedding derived from enrolled face image
    faceEmbedding: { type: [Number], default: undefined },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    approvedBy: { type: String },
    // Face photo approval workflow
    facePhotoStatus: { type: String, enum: ['none', 'pending', 'approved', 'rejected'], default: 'none' },
    facePhotoPendingBase64: { type: String },
    facePhotoBase64: { type: String },
    facePhotoApprovedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Teacher' },
    facePhotoApprovedAt: { type: Date }
  },
  { timestamps: true }
);

// Cleanup guard: whenever status is approved, purge any raw face images
StudentSchema.pre('save', function(next) {
  try {
    if (this.facePhotoStatus === 'approved') {
      this.facePhotoBase64 = null;
      this.facePhotoPendingBase64 = null;
    }
  } catch {}
  next();
});

// Also guard updates performed via findOneAndUpdate
StudentSchema.pre('findOneAndUpdate', function(next) {
  try {
    const update = this.getUpdate() || {};
    const status = update.facePhotoStatus || (update.$set && update.$set.facePhotoStatus);
    if (status === 'approved') {
      if (!update.$set) update.$set = {};
      update.$set.facePhotoBase64 = null;
      update.$set.facePhotoPendingBase64 = null;
      this.setUpdate(update);
    }
  } catch {}
  next();
});

module.exports = mongoose.models.Student || mongoose.model('Student', StudentSchema);