const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
// Optional ONNX ArcFace integration
let arcface = null;
try {
  arcface = require('./embeddings/arcface');
} catch {}

dotenv.config();

const app = express();
const port = process.env.PORT || 4000;
// Socket.IO setup with graceful fallback if dependency missing
let io = null;
let serverInstance = null;
try {
  const http = require('http');
  const { Server } = require('socket.io');
  serverInstance = http.createServer(app);
  io = new Server(serverInstance, {
    cors: { origin: '*', credentials: true },
  });
  io.on('connection', (socket) => {
    socket.on('disconnect', () => {});
  });
} catch (e) {
  console.warn('Socket.IO not available — running without real-time server');
}
const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/campus';
const jwtSecret = process.env.JWT_SECRET || 'dev-secret-change-me';

const allowOrigins = ['http://localhost:5173', 'http://localhost:8081', 'http://localhost:8082', 'http://localhost:8083', 'http://localhost:8084'];
const corsOptions = {
  origin: (origin, callback) => {
    // Allow any origin in non-production to simplify dev across LAN IPs
    if (!origin || process.env.NODE_ENV !== 'production') {
      return callback(null, true);
    }
    if (allowOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
};
app.use(cors(corsOptions));
app.use(express.json({ limit: '5mb' }));

// Models
const Student = require('./models/Student');
const Teacher = require('./models/Teacher');
const Admin = require('./models/Admin');
const ClassModel = require('./models/Class');
const Attendance = require('./models/Attendance');
const Course = require('./models/Course');
const Calendar = require('./models/Calendar');

// ---- Face embedding helpers ----
// Legacy deterministic embedding (128-dim) used for fallback/back-compat
async function computeLegacyEmbeddingFromBase64(base64) {
  try {
    const hex = crypto.createHash('sha256').update(String(base64)).digest('hex');
    const bytes = [];
    for (let i = 0; i < hex.length; i += 2) {
      bytes.push(parseInt(hex.substring(i, i + 2), 16));
    }
    const embedding = [];
    for (let i = 0; i < 128; i++) {
      const a = bytes[i % bytes.length];
      const b = bytes[(i * 7) % bytes.length];
      embedding.push((a + b) / 510);
    }
    return embedding;
  } catch (e) {
    // Fallback: basic downsample of char codes
    const arr = [];
    const step = Math.floor(String(base64).length / 128) || 1;
    for (let i = 0; i < String(base64).length; i += step) {
      arr.push(String(base64).charCodeAt(i) % 256);
      if (arr.length >= 128) break;
    }
    const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
    const std = Math.sqrt(arr.reduce((s, v) => s + (v - mean) * (v - mean), 0) / arr.length) || 1;
    return arr.map(v => (v - mean) / std);
  }
}

// Preferred ArcFace embedding (512-dim) if onnxruntime-node and model available
async function computeArcFaceEmbeddingFromBase64(base64) {
  if (!arcface || !arcface.computeArcFaceEmbeddingFromBase64) throw new Error('ArcFace unavailable');
  return await arcface.computeArcFaceEmbeddingFromBase64(base64);
}

// Unified helper: prefer ArcFace, fallback to legacy
async function computeEmbeddingFromBase64(base64) {
  try {
    return await computeArcFaceEmbeddingFromBase64(base64);
  } catch {
    return await computeLegacyEmbeddingFromBase64(base64);
  }
}

function compareEmbedding(a = [], b = []) {
  const dot = a.reduce((s, v, i) => s + v * (b[i] || 0), 0);
  const normA = Math.sqrt(a.reduce((s, v) => s + v * v, 0));
  const normB = Math.sqrt(b.reduce((s, v) => s + v * v, 0));
  const sim = normA && normB ? dot / (normA * normB) : 0;
  const confidence = Math.max(0, Math.min(1, (sim + 1) / 2));
  return { similarity: sim, confidence };
}

// Health
app.get('/api/health', (req, res) => {
  res.json({ ok: true, mongoUriSet: !!process.env.MONGODB_URI });
});

// JWT middleware
function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return res.status(401).json({ error: 'Missing token' });
  try {
    const token = authHeader.slice(7);
    const payload = jwt.verify(token, jwtSecret);
    req.auth = { userId: payload.sub, role: payload.role };
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

function requireRole(role) {
  return (req, res, next) => {
    if (!req.auth || req.auth.role !== role) return res.status(403).json({ error: 'Forbidden' });
    next();
  };
}

async function requireClassTeacher(req, res, next) {
  try {
    if (!req.auth) return res.status(403).json({ error: 'Forbidden' });
    if (req.auth.role === 'admin') return next();
    if (req.auth.role !== 'teacher') return res.status(403).json({ error: 'Forbidden' });
    const teacher = await Teacher.findById(req.auth.userId).lean();
    if (!teacher) return res.status(403).json({ error: 'Forbidden' });
    if (!teacher.isClassTeacher) return res.status(403).json({ error: 'Class teacher required' });
    next();
  } catch (e) {
    console.error('requireClassTeacher error', e);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
}

// Register Student
app.post('/api/students', async (req, res) => {
  try {
    const payload = req.body || {};
    const required = ['fullName', 'department', 'year', 'section', 'rollNumber', 'email'];
    for (const k of required) {
      if (!payload[k]) return res.status(400).json({ error: `Missing field: ${k}` });
    }
    const existing = await Student.findOne({ email: payload.email });
    if (existing) return res.status(409).json({ error: 'Student already registered', id: existing._id });
    const doc = await Student.create({
      fullName: payload.fullName,
      department: payload.department,
      year: payload.year,
      section: payload.section,
      rollNumber: payload.rollNumber,
      email: payload.email,
      photoUrl: payload.photoUrl || null,
      status: 'approved'
    });
    return res.status(201).json({ id: doc._id, status: doc.status });
  } catch (err) {
    console.error('POST /api/students error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Register Teacher
app.post('/api/teachers', async (req, res) => {
  try {
    const payload = req.body || {};
    const required = ['fullName', 'department', 'assignedYear', 'staffId', 'email'];
    for (const k of required) {
      if (!payload[k]) return res.status(400).json({ error: `Missing field: ${k}` });
    }
    const existing = await Teacher.findOne({ email: payload.email });
    if (existing) return res.status(409).json({ error: 'Teacher already registered', id: existing._id });
    const doc = await Teacher.create({
      fullName: payload.fullName,
      department: payload.department,
      assignedYear: payload.assignedYear,
      isClassTeacher: !!payload.isClassTeacher,
      staffId: payload.staffId,
      email: payload.email,
      photoUrl: payload.photoUrl || null,
      status: 'approved'
    });
    return res.status(201).json({ id: doc._id, status: doc.status });
  } catch (err) {
    console.error('POST /api/teachers error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Auth: Register Student (with password)
app.post('/api/auth/register-student', async (req, res) => {
  try {
    const payload = req.body || {};
    const required = ['fullName', 'department', 'year', 'section', 'rollNumber', 'email', 'password'];
    for (const k of required) {
      if (!payload[k]) return res.status(400).json({ error: `Missing field: ${k}` });
    }
    const existing = await Student.findOne({ email: payload.email });
    if (existing) return res.status(409).json({ error: 'Student already registered', id: existing._id });
    const passwordHash = await bcrypt.hash(String(payload.password), 10);
    const doc = await Student.create({
      fullName: payload.fullName,
      department: payload.department,
      year: payload.year,
      section: payload.section,
      rollNumber: payload.rollNumber,
      email: payload.email,
      passwordHash,
      photoUrl: payload.photoUrl || null,
      status: 'approved'
    });
    const token = jwt.sign({ sub: doc._id, role: 'student' }, jwtSecret, { expiresIn: '7d' });
    return res.status(201).json({ id: doc._id, role: 'student', status: doc.status, token });
  } catch (err) {
    console.error('POST /api/auth/register-student error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Auth: Register Teacher (with password)
app.post('/api/auth/register-teacher', async (req, res) => {
  try {
    const payload = req.body || {};
    const required = ['fullName', 'department', 'assignedYear', 'staffId', 'email', 'password'];
    for (const k of required) {
      if (!payload[k]) return res.status(400).json({ error: `Missing field: ${k}` });
    }
    const existing = await Teacher.findOne({ email: payload.email });
    if (existing) return res.status(409).json({ error: 'Teacher already registered', id: existing._id });
    const passwordHash = await bcrypt.hash(String(payload.password), 10);
    const doc = await Teacher.create({
      fullName: payload.fullName,
      department: payload.department,
      assignedYear: payload.assignedYear,
      isClassTeacher: !!payload.isClassTeacher,
      staffId: payload.staffId,
      email: payload.email,
      passwordHash,
      photoUrl: payload.photoUrl || null,
      status: 'approved'
    });
    const token = jwt.sign({ sub: doc._id, role: 'teacher' }, jwtSecret, { expiresIn: '7d' });
    return res.status(201).json({ id: doc._id, role: 'teacher', status: doc.status, token });
  } catch (err) {
    console.error('POST /api/auth/register-teacher error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Auth: Login (either student or teacher)
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Missing email or password' });
    const teacher = await Teacher.findOne({ email });
    if (teacher && teacher.passwordHash) {
      const ok = await bcrypt.compare(String(password), teacher.passwordHash);
      if (ok) {
        const token = jwt.sign({ sub: teacher._id, role: 'teacher' }, jwtSecret, { expiresIn: '7d' });
        return res.json({ id: teacher._id, role: 'teacher', status: teacher.status, token });
      }
    }
    const student = await Student.findOne({ email });
    if (student && student.passwordHash) {
      const ok = await bcrypt.compare(String(password), student.passwordHash);
      if (ok) {
        const token = jwt.sign({ sub: student._id, role: 'student' }, jwtSecret, { expiresIn: '7d' });
        return res.json({ id: student._id, role: 'student', status: student.status, token });
      }
    }
    return res.status(401).json({ error: 'Invalid credentials' });
  } catch (err) {
    console.error('POST /api/auth/login error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Approvals list (teachers)
app.get('/api/teachers', async (req, res) => {
  try {
    const { status = 'pending' } = req.query;
    const docs = await Teacher.find({ status }).sort({ createdAt: -1 }).lean();
    res.json(docs);
  } catch (err) {
    console.error('GET /api/teachers error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Approve/Reject teacher
app.patch('/api/teachers/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!['approved', 'rejected', 'pending'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const doc = await Teacher.findByIdAndUpdate(id, { status }, { new: true });
    if (!doc) return res.status(404).json({ error: 'Not found' });
    res.json({ id: doc._id, status: doc.status });
  } catch (err) {
    console.error('PATCH /api/teachers/:id error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Approvals list (students) with filters
app.get('/api/students', async (req, res) => {
  try {
    const { status = 'pending', department, year } = req.query;
    const q = { status };
    if (department) q.department = department;
    if (year) q.year = year;
    const docs = await Student.find(q).sort({ createdAt: -1 }).lean();
    res.json(docs);
  } catch (err) {
    console.error('GET /api/students error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Approve/Reject student, record approver
app.patch('/api/students/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { status, approvedBy } = req.body;
    if (!['approved', 'rejected', 'pending'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const update = { status };
    if (approvedBy) update.approvedBy = approvedBy;
    const doc = await Student.findByIdAndUpdate(id, update, { new: true });
    if (!doc) return res.status(404).json({ error: 'Not found' });
    res.json({ id: doc._id, status: doc.status, approvedBy: doc.approvedBy || null });
  } catch (err) {
    console.error('PATCH /api/students/:id error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// User status by email (simple lookup for mobile)
app.get('/api/users/status', async (req, res) => {
  try {
    const { email } = req.query;
    if (!email) return res.status(400).json({ error: 'Missing email' });
    const admin = await Admin.findOne({ email }).lean();
    if (admin) return res.json({ role: 'admin', status: 'approved' });
    const teacher = await Teacher.findOne({ email }).lean();
    if (teacher) return res.json({ role: 'teacher', status: teacher.status });
    const student = await Student.findOne({ email }).lean();
    if (student) return res.json({ role: 'student', status: student.status });
    return res.json({ role: null, status: null });
  } catch (err) {
    console.error('GET /api/users/status error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Admin auth
app.post('/api/auth/register-admin', async (req, res) => {
  try {
    const { email, password, fullName, adminKey } = req.body || {};
    const setupKey = process.env.ADMIN_SETUP_KEY || '';
    if (!adminKey || adminKey !== setupKey) return res.status(403).json({ error: 'Invalid setup key' });
    if (!email || !password) return res.status(400).json({ error: 'Missing email or password' });
    const existing = await Admin.findOne({ email });
    if (existing) return res.status(409).json({ error: 'Admin already exists' });
    const passwordHash = await bcrypt.hash(String(password), 10);
    const admin = await Admin.create({ email, passwordHash, fullName: fullName || null });
    const token = jwt.sign({ sub: admin._id, role: 'admin' }, jwtSecret, { expiresIn: '7d' });
    return res.status(201).json({ id: admin._id, role: 'admin', status: 'approved', token });
  } catch (err) {
    console.error('POST /api/auth/register-admin error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.post('/api/auth/login-admin', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Missing email or password' });
    const admin = await Admin.findOne({ email });
    if (!admin || !admin.passwordHash) return res.status(401).json({ error: 'Invalid credentials' });
    const ok = await bcrypt.compare(String(password), admin.passwordHash);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });
    const token = jwt.sign({ sub: admin._id, role: 'admin' }, jwtSecret, { expiresIn: '7d' });
    return res.json({ id: admin._id, role: 'admin', status: 'approved', token });
  } catch (err) {
    console.error('POST /api/auth/login-admin error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Student self profile
app.get('/api/student/me', verifyToken, requireRole('student'), async (req, res) => {
  try {
    const doc = await Student.findById(req.auth.userId).lean();
    if (!doc) return res.status(404).json({ error: 'Not found' });
    res.json(doc);
  } catch (err) {
    console.error('GET /api/student/me error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Student: Upload face photo for teacher approval
app.post('/api/student/face-photo', verifyToken, requireRole('student'), async (req, res) => {
  try {
    const { base64 } = req.body || {};
    if (!base64 || typeof base64 !== 'string') {
      return res.status(400).json({ error: 'Missing base64' });
    }
    const update = {
      facePhotoPendingBase64: base64,
      facePhotoStatus: 'pending',
      facePhotoApprovedBy: null,
      facePhotoApprovedAt: null,
    };
    const doc = await Student.findByIdAndUpdate(req.auth.userId, update, { new: true }).lean();
    if (!doc) return res.status(404).json({ error: 'Student not found' });
    res.json({ ok: true, facePhotoStatus: doc.facePhotoStatus });
  } catch (err) {
    console.error('POST /api/student/face-photo error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ---- Face enrollment (student) ----
app.post('/api/face/enroll', verifyToken, requireRole('student'), async (req, res) => {
  try {
    const { base64 } = req.body || {};
    if (!base64 || typeof base64 !== 'string') {
      return res.status(400).json({ error: 'Missing base64' });
    }
    const embedding = await computeEmbeddingFromBase64(base64);
    const student = await Student.findByIdAndUpdate(
      req.auth.userId,
      { faceEmbedding: embedding },
      { new: true }
    ).lean();
    if (!student) return res.status(404).json({ error: 'Student not found' });
    res.json({ ok: true, dims: embedding.length });
  } catch (err) {
    console.error('POST /api/face/enroll error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Classes
// Admin: Create class with geofence and IP restriction
app.post('/api/classes/create', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const payload = req.body || {};
    const required = ['department', 'year', 'section'];
    for (const k of required) {
      if (!payload[k]) return res.status(400).json({ error: `Missing field: ${k}` });
    }
    const code = `${payload.department}-${payload.year}-${payload.section}-${payload.semester || ''}`.replace(/\s+/g, '');
    const existing = await ClassModel.findOne({ code });
    if (existing) return res.status(409).json({ error: 'Class already exists', id: existing._id });
    const cls = await ClassModel.create({
      name: payload.name || `${payload.department}-${payload.year}${payload.section ? '-' + payload.section : ''}`,
      department: payload.department,
      year: payload.year,
      section: payload.section,
      semester: payload.semester || null,
      code,
      room: payload.room || null,
      ipAddress: payload.ipAddress || null,
      geofence: payload.geofence || null,
      classTeacher: payload.classTeacher || null,
      staffAssigned: Array.isArray(payload.staffAssigned) ? payload.staffAssigned : [],
      studentIds: Array.isArray(payload.students) ? payload.students : [],
      courses: [],
    });
    res.status(201).json(cls);
  } catch (err) {
    console.error('POST /api/classes/create error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.post('/api/classes', verifyToken, requireClassTeacher, async (req, res) => {
  try {
    const payload = req.body || {};
    const required = ['department', 'year', 'section'];
    for (const k of required) {
      if (!payload[k]) return res.status(400).json({ error: `Missing field: ${k}` });
    }
    const code = `${payload.department}-${payload.year}-${payload.section}-${payload.semester || ''}`.replace(/\s+/g, '');
    const existing = await ClassModel.findOne({ code });
    if (existing) return res.status(409).json({ error: 'Class already exists', id: existing._id });
    const cls = await ClassModel.create({
      department: payload.department,
      year: payload.year,
      section: payload.section,
      semester: payload.semester || null,
      code,
      classTeacher: payload.classTeacher || req.auth.userId,
      studentIds: [],
    });
    res.status(201).json(cls);
  } catch (err) {
    console.error('POST /api/classes error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.get('/api/classes', async (req, res) => {
  try {
    const { department, year, section } = req.query;
    const q = {};
    if (department) q.department = department;
    if (year) q.year = year;
    if (section) q.section = section;
    const docs = await ClassModel.find(q).sort({ createdAt: -1 }).lean();
    res.json(docs);
  } catch (err) {
    console.error('GET /api/classes error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.patch('/api/classes/:id', verifyToken, requireClassTeacher, async (req, res) => {
  try {
    const { id } = req.params;
    const update = {};
    const allowed = ['department', 'year', 'section', 'semester', 'classTeacher', 'geofence', 'ipAddress', 'requireFace'];
    for (const k of allowed) {
      if (k in req.body) update[k] = req.body[k];
    }
    if (update.department || update.year || update.section || update.semester) {
      const doc = await ClassModel.findById(id).lean();
      const department = update.department || doc.department;
      const year = update.year || doc.year;
      const section = update.section || doc.section;
      const semester = update.semester || doc.semester || '';
      update.code = `${department}-${year}-${section}-${semester}`.replace(/\s+/g, '');
    }
    const cls = await ClassModel.findByIdAndUpdate(id, update, { new: true });
    if (!cls) return res.status(404).json({ error: 'Not found' });
    // Emit classUpdated for realtime clients
    try { io && io.emit('classUpdated', { id: cls._id, update }); } catch {}
    res.json(cls);
  } catch (err) {
    console.error('PATCH /api/classes/:id error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// --- Staff Finder endpoints ---
// List staff with optional filters: department, q (name or staffId), presenceStatus
app.get('/api/staff', verifyToken, async (req, res) => {
  try {
    const { department, q, presenceStatus } = req.query;
    const find = { status: 'approved' };
    if (department) find.department = department;
    if (presenceStatus) find.presenceStatus = presenceStatus;
    const docs = await Teacher.find(find).lean();
    let list = docs;
    if (q) {
      const s = String(q).toLowerCase();
      list = docs.filter((t) =>
        String(t.fullName || '').toLowerCase().includes(s) || String(t.staffId || '').toLowerCase().includes(s)
      );
    }
    res.json(list);
  } catch (err) {
    console.error('GET /api/staff error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Teacher updates own location/status
app.post('/api/staff/:id/update-location', verifyToken, requireRole('teacher'), async (req, res) => {
  try {
    const { id } = req.params;
    if (String(id) !== String(req.auth.userId)) return res.status(403).json({ error: 'Cannot update other staff' });
    const { latitude, longitude, room, presenceStatus, classId } = req.body || {};
    const update = {
      lastUpdated: new Date(),
    };
    if (latitude != null && longitude != null) update.location = { latitude: Number(latitude), longitude: Number(longitude) };
    if (room != null) update.room = room;
    if (presenceStatus) update.presenceStatus = presenceStatus;
    if (classId) update.classId = classId;
    const doc = await Teacher.findByIdAndUpdate(id, update, { new: true }).lean();
    if (!doc) return res.status(404).json({ error: 'Not found' });
    try {
      io && io.emit('teacherLocationUpdated', {
        id: doc._id,
        fullName: doc.fullName,
        staffId: doc.staffId,
        department: doc.department,
        presenceStatus: doc.presenceStatus,
        room: doc.room || null,
        classId: doc.classId || null,
        location: doc.location || null,
        lastUpdated: doc.lastUpdated,
      });
    } catch {}
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /api/staff/:id/update-location error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Admin: Assign staff (teachers) to class
app.put('/api/classes/:id/assign-staff', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { teacherIds = [], emails = [], classTeacher = null } = req.body || {};
    const cls = await ClassModel.findById(id);
    if (!cls) return res.status(404).json({ error: 'Class not found' });
    let ids = Array.isArray(teacherIds) ? teacherIds.slice() : [];
    if (Array.isArray(emails) && emails.length) {
      const found = await Teacher.find({ email: { $in: emails } }).select('_id').lean();
      ids = ids.concat(found.map((f) => f._id));
    }
    const update = { $addToSet: { staffAssigned: { $each: ids } } };
    if (classTeacher) update.$set = { classTeacher };
    await ClassModel.findByIdAndUpdate(id, update, { new: true });
    const updated = await ClassModel.findById(id).populate('staffAssigned').lean();
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/classes/:id/assign-staff error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Admin: Add students to class (alias of teacher route)
app.put('/api/classes/:id/add-students', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { studentIds = [], emails = [] } = req.body || {};
    const cls = await ClassModel.findById(id);
    if (!cls) return res.status(404).json({ error: 'Class not found' });
    let ids = Array.isArray(studentIds) ? studentIds.slice() : [];
    if (Array.isArray(emails) && emails.length) {
      const found = await Student.find({ email: { $in: emails } }).select('_id').lean();
      ids = ids.concat(found.map((f) => f._id));
    }
    await ClassModel.findByIdAndUpdate(id, { $addToSet: { studentIds: { $each: ids } } }, { new: true });
    const updated = await ClassModel.findById(id).populate('studentIds').lean();
    res.json(updated);
  } catch (err) {
    console.error('PUT /api/classes/:id/add-students error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Teacher (class teacher): List students with pending face photo approvals
app.get('/api/teacher/pending-face-photos', verifyToken, requireClassTeacher, async (req, res) => {
  try {
    const teacherId = req.auth.userId;
    const classes = await ClassModel.find({ classTeacher: teacherId }).select('_id studentIds').lean();
    const studentSet = new Set();
    classes.forEach(c => (c.studentIds || []).forEach(s => studentSet.add(String(s))));
    const studentIds = Array.from(studentSet);
    if (!studentIds.length) return res.json([]);
    const students = await Student.find({ _id: { $in: studentIds }, facePhotoStatus: 'pending' })
      .select('_id fullName department year section rollNumber photoUrl facePhotoPendingBase64')
      .lean();
    res.json(students);
  } catch (err) {
    console.error('GET /api/teacher/pending-face-photos error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Teacher (class teacher): Approve a student's face photo and enroll embedding
app.post('/api/teacher/face-photo/:studentId/approve', verifyToken, requireClassTeacher, async (req, res) => {
  try {
    const teacherId = req.auth.userId;
    const { studentId } = req.params;
    const clsCount = await ClassModel.countDocuments({ classTeacher: teacherId, studentIds: studentId });
    if (!clsCount) return res.status(403).json({ error: 'Forbidden: student not in your class' });
    const student = await Student.findById(studentId);
    if (!student) return res.status(404).json({ error: 'Student not found' });
    if (student.facePhotoStatus !== 'pending' || !student.facePhotoPendingBase64) {
      return res.status(400).json({ error: 'No pending face photo for student' });
    }
    const embedding = await computeEmbeddingFromBase64(student.facePhotoPendingBase64);
    // Store only the computed embedding; purge raw images for privacy compliance
    student.faceEmbedding = embedding;
    student.facePhotoBase64 = null; // do not retain approved raw photo
    student.facePhotoPendingBase64 = null; // purge pending photo after approval
    student.facePhotoStatus = 'approved';
    student.facePhotoApprovedBy = teacherId;
    student.facePhotoApprovedAt = new Date();
    await student.save();
    res.json({ ok: true, enrolledDims: embedding.length });
  } catch (err) {
    console.error('POST /api/teacher/face-photo/:studentId/approve error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Teacher (class teacher): Reject a student's face photo
app.post('/api/teacher/face-photo/:studentId/reject', verifyToken, requireClassTeacher, async (req, res) => {
  try {
    const teacherId = req.auth.userId;
    const { studentId } = req.params;
    const clsCount = await ClassModel.countDocuments({ classTeacher: teacherId, studentIds: studentId });
    if (!clsCount) return res.status(403).json({ error: 'Forbidden: student not in your class' });
    const update = {
      facePhotoStatus: 'rejected',
      facePhotoPendingBase64: null,
      facePhotoApprovedBy: null,
      facePhotoApprovedAt: null,
    };
    const student = await Student.findByIdAndUpdate(studentId, update, { new: true }).lean();
    if (!student) return res.status(404).json({ error: 'Student not found' });
    res.json({ ok: true, facePhotoStatus: student.facePhotoStatus });
  } catch (err) {
    console.error('POST /api/teacher/face-photo/:studentId/reject error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.post('/api/classes/:id/students', verifyToken, requireClassTeacher, async (req, res) => {
  try {
    const { id } = req.params;
    const { studentIds = [], emails = [] } = req.body || {};
    const cls = await ClassModel.findById(id);
    if (!cls) return res.status(404).json({ error: 'Class not found' });
    let ids = Array.isArray(studentIds) ? studentIds.slice() : [];
    if (Array.isArray(emails) && emails.length) {
      const found = await Student.find({ email: { $in: emails } }).select('_id').lean();
      ids = ids.concat(found.map((f) => f._id));
    }
    await ClassModel.findByIdAndUpdate(id, { $addToSet: { studentIds: { $each: ids } } }, { new: true });
    const updated = await ClassModel.findById(id).populate('studentIds').lean();
    res.json(updated);
  } catch (err) {
    console.error('POST /api/classes/:id/students error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.get('/api/classes/:id/students', verifyToken, requireRole('teacher'), async (req, res) => {
  try {
    const { id } = req.params;
    const cls = await ClassModel.findById(id).populate('studentIds').lean();
    if (!cls) return res.status(404).json({ error: 'Class not found' });
    res.json(cls.studentIds || []);
  } catch (err) {
    console.error('GET /api/classes/:id/students error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Teacher: List classes assigned to this teacher
app.get('/api/teacher/classes', verifyToken, requireRole('teacher'), async (req, res) => {
  try {
    const teacherId = req.auth.userId;
    const docs = await ClassModel.find({ staffAssigned: teacherId }).sort({ createdAt: -1 }).lean();
    res.json(docs);
  } catch (err) {
    console.error('GET /api/teacher/classes error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Student: List classes the student belongs to
app.get('/api/student/classes', verifyToken, requireRole('student'), async (req, res) => {
  try {
    const studentId = req.auth.userId;
    const docs = await ClassModel.find({ studentIds: studentId }).sort({ createdAt: -1 }).lean();
    res.json(docs);
  } catch (err) {
    console.error('GET /api/student/classes error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Admin: List courses (optional filters)

// Attendance
// Config: Allow a morning window where students can self-mark without geofence/IP
const ALLOW_MORNING_SELF_MARK = String(process.env.ALLOW_MORNING_SELF_MARK || 'true') === 'true';
const MORNING_SELF_MARK_START_HOUR = Number(process.env.MORNING_SELF_MARK_START_HOUR || 7); // 7AM local
const MORNING_SELF_MARK_END_HOUR = Number(process.env.MORNING_SELF_MARK_END_HOUR || 10); // before 10AM local

function normalizeDate(d) {
  const date = new Date(d);
  date.setHours(0, 0, 0, 0);
  return date;
}

app.post('/api/attendance/mark', verifyToken, requireRole('teacher'), async (req, res) => {
  try {
    const { classId, period, date, entries } = req.body || {};
    if (!classId || !Array.isArray(entries) || entries.length === 0) {
      return res.status(400).json({ error: 'Missing classId or entries' });
    }
    const cls = await ClassModel.findById(classId).lean();
    if (!cls) return res.status(404).json({ error: 'Class not found' });
    const theDate = normalizeDate(date || new Date());
    const results = [];
    for (const e of entries) {
      if (!e.studentId || !e.status) continue;
      const doc = await Attendance.findOneAndUpdate(
        { classId, studentId: e.studentId, date: theDate, period: period || null },
        { $set: { status: e.status, recordedBy: req.auth.userId, notes: e.notes || null } },
        { upsert: true, new: true }
      );
      results.push(doc);
    }
    res.json({ count: results.length });
  } catch (err) {
    console.error('POST /api/attendance/mark error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.get('/api/attendance', verifyToken, async (req, res) => {
  try {
    const { classId, studentId, date, from, to, status } = req.query;
    const q = {};
    if (classId) q.classId = classId;
    if (studentId) q.studentId = studentId;
    if (status) q.status = status;
    if (date) {
      const d = normalizeDate(date);
      const next = new Date(d);
      next.setDate(next.getDate() + 1);
      q.date = { $gte: d, $lt: next };
    } else if (from || to) {
      const gte = from ? normalizeDate(from) : new Date(0);
      const lt = to ? normalizeDate(to) : new Date();
      q.date = { $gte: gte, $lt: lt };
    }
    const docs = await Attendance.find(q).sort({ date: -1 }).lean();
    res.json(docs);
  } catch (err) {
    console.error('GET /api/attendance error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ---- Semester Calendar ----
// Create calendar entry (admin)
app.post('/api/calendar', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const payload = req.body || {};
    const required = ['date', 'type', 'title'];
    for (const k of required) {
      if (!payload[k]) return res.status(400).json({ error: `Missing field: ${k}` });
    }
    const doc = await Calendar.create({
      date: new Date(payload.date),
      type: payload.type,
      title: payload.title,
      description: payload.description || '',
      department: payload.department || null,
      year: payload.year || null,
      classId: payload.classId || null,
      createdBy: req.auth.userId,
    });
    res.status(201).json(doc);
  } catch (err) {
    console.error('POST /api/calendar error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// List calendar entries (admin/teacher/student)
app.get('/api/calendar', async (req, res) => {
  try {
    const { from, to, department, year, classId, type } = req.query;
    const q = {};
    if (department) q.department = department;
    if (year) q.year = year;
    if (classId) q.classId = classId;
    if (type) q.type = type;
    if (from || to) {
      const gte = from ? new Date(from) : new Date(0);
      const lt = to ? new Date(to) : new Date('2100-01-01');
      q.date = { $gte: gte, $lt: lt };
    }
    const docs = await Calendar.find(q).sort({ date: 1 }).lean();
    res.json(docs);
  } catch (err) {
    console.error('GET /api/calendar error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Update calendar entry (admin)
app.patch('/api/calendar/:id', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const allowed = ['date', 'type', 'title', 'description', 'department', 'year', 'classId'];
    const update = {};
    for (const k of allowed) {
      if (k in req.body) update[k] = req.body[k];
    }
    if (update.date) update.date = new Date(update.date);
    const doc = await Calendar.findByIdAndUpdate(id, update, { new: true });
    if (!doc) return res.status(404).json({ error: 'Not found' });
    res.json(doc);
  } catch (err) {
    console.error('PATCH /api/calendar/:id error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Delete calendar entry (admin)
app.delete('/api/calendar/:id', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const doc = await Calendar.findByIdAndDelete(id);
    if (!doc) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/calendar/:id error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Student: Mark attendance with geofence and IP validation
function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371e3; // meters
  const toRad = (v) => (v * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function ipMatches(ip, target) {
  if (!ip || !target) return false;
  if (ip === target) return true;
  // Optional subnet fallback e.g., 192.168.1.x
  const toSubnet = (s) => s.split('.').slice(0, 3).join('.');
  return toSubnet(ip) === toSubnet(target);
}

app.post('/api/attendance/mark-self', verifyToken, requireRole('student'), async (req, res) => {
  try {
    const { classId, period, date, location, ipAddress, faceBase64 } = req.body || {};
    if (!classId || !location || typeof location.latitude !== 'number' || typeof location.longitude !== 'number') {
      return res.status(400).json({ error: 'Missing classId or location' });
    }
    const cls = await ClassModel.findById(classId).lean();
    if (!cls) return res.status(404).json({ error: 'Class not found' });
    // Determine whether enforcement should be bypassed in morning window
    const now = new Date();
    const hour = now.getHours();
    const withinMorningWindow = hour >= MORNING_SELF_MARK_START_HOUR && hour < MORNING_SELF_MARK_END_HOUR;
    const bypassEnforcement = ALLOW_MORNING_SELF_MARK && withinMorningWindow;
    const gf = cls.geofence || {};
    if (!bypassEnforcement && (!gf.latitude || !gf.longitude || !gf.radius)) {
      return res.status(403).json({ error: 'Geofence not configured' });
    }
    const dist = haversineMeters(gf.latitude, gf.longitude, location.latitude, location.longitude);
    const withinFence = dist <= Number(gf.radius || 0);
    // Prefer payload IP, else infer from headers/connection
    const inferredIp = String(
      (req.headers['x-forwarded-for'] || '')?.split(',')[0] || req.ip || req.socket?.remoteAddress || ''
    ).replace('::ffff:', '');
    const clientIp = String(ipAddress || inferredIp);
    const ipOk = cls.ipAddress ? ipMatches(clientIp, String(cls.ipAddress)) : true;
    if (!bypassEnforcement && (!withinFence || !ipOk)) {
      return res.status(403).json({ error: 'Outside geofence or invalid IP', details: { withinFence, ipOk, clientIp, requiredIp: cls.ipAddress } });
    }

    // Face verification (if class requires it) unless explicitly within bypass window
    if (cls.requireFace && !bypassEnforcement) {
      const student = await Student.findById(req.auth.userId).lean();
      const threshold = Number(process.env.FACE_MATCH_THRESHOLD || 0.85);
      if (!student || !Array.isArray(student.faceEmbedding) || student.faceEmbedding.length <= 0) {
        return res.status(400).json({ error: 'Face not enrolled for student' });
      }
      if (!faceBase64 || typeof faceBase64 !== 'string') {
        return res.status(400).json({ error: 'Missing faceBase64 for verification' });
      }
      // Ensure we compute embedding with the same pipeline/dimension
      let emb = null;
      if (student.faceEmbedding.length >= 512) {
        try {
          emb = await computeArcFaceEmbeddingFromBase64(faceBase64);
        } catch {
          emb = await computeEmbeddingFromBase64(faceBase64);
        }
      } else {
        emb = await computeLegacyEmbeddingFromBase64(faceBase64);
      }
      const { confidence } = compareEmbedding(emb, student.faceEmbedding);
      if (confidence < threshold) {
        return res.status(403).json({ error: 'Face verification failed', confidence, threshold });
      }
    }

    const theDate = normalizeDate(date || new Date());
    const doc = await Attendance.findOneAndUpdate(
      { classId, studentId: req.auth.userId, date: theDate, period: period || null },
      { $set: { status: 'present', recordedBy: null } },
      { upsert: true, new: true }
    );
    res.json({ ok: true, id: doc._id, bypass: bypassEnforcement, window: withinMorningWindow ? { startHour: MORNING_SELF_MARK_START_HOUR, endHour: MORNING_SELF_MARK_END_HOUR } : null });
  } catch (err) {
    console.error('POST /api/attendance/mark-self error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Utility: Return requester IP information (for debugging and client helpers)
app.get('/api/ip', (req, res) => {
  try {
    const forwarded = String(req.headers['x-forwarded-for'] || '');
    const ip = String(req.ip || req.socket?.remoteAddress || '').replace('::ffff:', '');
    const list = forwarded ? forwarded.split(',').map((s) => s.trim()) : [];
    res.json({ ip, forwarded: list });
  } catch (e) {
    res.json({ ip: null, forwarded: [] });
  }
});

// Admin: Create course and link to class
app.post('/api/courses/create', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const payload = req.body || {};
    const required = ['courseName', 'subjectCode', 'classId'];
    for (const k of required) {
      if (!payload[k]) return res.status(400).json({ error: `Missing field: ${k}` });
    }
    const course = await Course.create({
      courseName: payload.courseName,
      subjectCode: payload.subjectCode,
      credits: Number(payload.credits || 0),
      linkedFaculty: payload.linkedFaculty || null,
      syllabusUrl: payload.syllabusUrl || null,
      classId: payload.classId,
    });
    await ClassModel.findByIdAndUpdate(payload.classId, { $addToSet: { courses: course._id } });
    res.status(201).json(course);
  } catch (err) {
    console.error('POST /api/courses/create error', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// Admin: Create zone

// Connect and start
let mongoConnected = false;
mongoose
  .connect(mongoUri)
  .then(() => {
    mongoConnected = true;
    console.log('MongoDB connected');
  })
  .catch((err) => {
    console.error('MongoDB connection error:', err.message);
  })
  .finally(() => {
    const start = () => {
      if (serverInstance) {
        serverInstance.listen(port, () => {
          console.log(`Server (Socket.IO ${io ? 'enabled' : 'disabled'}) listening on http://localhost:${port}`);
          if (!mongoConnected) {
            console.warn('Server started without MongoDB connection. Set MONGODB_URI and ensure MongoDB is reachable.');
          }
        });
      } else {
        app.listen(port, () => {
          console.log(`Server listening on http://localhost:${port}`);
          if (!mongoConnected) {
            console.warn('Server started without MongoDB connection. Set MONGODB_URI and ensure MongoDB is reachable.');
          }
        });
      }
    };
    start();
  });

// ---- Retention policy: auto purge stale pending face photos ----
const PENDING_FACE_RETENTION_DAYS = Number(process.env.PENDING_FACE_RETENTION_DAYS || 7);
const PURGE_INTERVAL_MS = Number(process.env.PENDING_FACE_PURGE_INTERVAL_MS || (24 * 60 * 60 * 1000)); // default daily

async function purgeOldPendingFacePhotos() {
  try {
    const cutoff = new Date(Date.now() - PENDING_FACE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const res = await Student.updateMany(
      { facePhotoStatus: 'pending', updatedAt: { $lt: cutoff } },
      { $set: { facePhotoPendingBase64: null, facePhotoStatus: 'none' } }
    );
    if (res.modifiedCount) {
      console.log(`[Retention] Purged ${res.modifiedCount} stale pending face photos older than ${PENDING_FACE_RETENTION_DAYS} days`);
    }
  } catch (err) {
    console.error('[Retention] purgeOldPendingFacePhotos error:', err?.message || err);
  }
}

// Schedule periodic purge
setInterval(purgeOldPendingFacePhotos, PURGE_INTERVAL_MS);
// Run once at startup
purgeOldPendingFacePhotos();