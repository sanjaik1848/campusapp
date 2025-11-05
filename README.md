# Smart Campus Connect

Cross-platform React Native app (Expo) and a web-based admin dashboard for real-time attendance, staff location, scheduling, and learning resources.

## Monorepo Structure
- `mobile/` — Expo React Native app (Android, iOS, Web preview)
- `admin/` — Vite React TypeScript admin dashboard

## Core Tech
- Mobile: Expo (RN), React Navigation, Expo Location/Network/Notifications/Secure Store
- Admin: React Router, MUI, Recharts, PapaParse, jsPDF
- Backend: Firebase Auth, Firestore, Storage (plus optional Node/Express for advanced APIs)

## Quick Start
1. Install Node 18+ and Expo CLI: `npm i -g expo-cli` (optional)
2. Admin: `cd admin && npm install && npm run dev` → http://localhost:5173/
3. Mobile: `cd mobile && npm install && npm run android` or `npm run web` (web preview)
4. Optional backend (MongoDB): `cd server && npm install && npm run dev` → http://localhost:4000/

## Firebase Configuration
Mobile reads keys from `mobile/app.json` under `expo.extra.firebase`:
```json
{
  "expo": {
    "extra": {
      "firebase": {
        "apiKey": "...",
        "authDomain": "...",
        "projectId": "...",
        "storageBucket": "...",
        "messagingSenderId": "...",
        "appId": "...",
        "measurementId": "..."
      }
    }
  }
}
```

Admin uses Vite env vars. Copy `.env.example` → `.env` and fill values:
```
VITE_FIREBASE_API_KEY=...
VITE_FIREBASE_AUTH_DOMAIN=...
VITE_FIREBASE_PROJECT_ID=...
VITE_FIREBASE_STORAGE_BUCKET=...
VITE_FIREBASE_MESSAGING_SENDER_ID=...
VITE_FIREBASE_APP_ID=...
VITE_FIREBASE_MEASUREMENT_ID=...
```

## Server (MongoDB) Setup

- Install MongoDB locally (Windows):
  - Download “MongoDB Community Server” MSI from https://www.mongodb.com/try/download/community
  - Install with defaults (includes `mongod` service and `mongosh`). Ensure the Windows service is running.
  - Verify: open a terminal and run `mongosh`, then `show dbs`.
- Configure server environment:
  - Copy `server/.env.example` to `server/.env` and set:
    - `MONGODB_URI=mongodb://127.0.0.1:27017/campus`
    - `PORT=4000`
    - Optional attendance window (morning self-mark):
      - `ALLOW_MORNING_SELF_MARK=true` (enables a grace window)
      - `MORNING_SELF_MARK_START_HOUR=7` (local hour, inclusive)
      - `MORNING_SELF_MARK_END_HOUR=10` (local hour, exclusive)
    - When enabled, students can self-mark attendance in the configured morning window without geofence/IP validation; outside the window, normal geofence/IP rules apply.
- Start the server:
  - `cd server && npm run dev`
  - Expected logs: `Server listening on http://localhost:4000` and `MongoDB connected`
- Health check:
  - `curl http://localhost:4000/api/health` → `{ ok: true }`

### Using MongoDB Atlas (cloud)
- Create a free cluster at https://www.mongodb.com/cloud/atlas
- Allow your IP in Network Access, create a database user, and get the connection string.
- Set `MONGODB_URI` in `server/.env` to the Atlas URI.

### Integration Plan
- Mobile and Admin will call the server for registration, approvals, and status checks.
- Keep Firebase Auth temporarily for login flows while data shifts to MongoDB.

## Roles & Auth (Mobile)
- Login via Firebase Email/Password (OTP later)
- Role-based routing: Admin, Teacher, Student
- Firestore document: `users/{uid}` with `{ role: 'admin'|'teacher'|'student' }`
- Dev guard: Login disabled until Firebase config is present

## Admin Routes
- `/` Dashboard
- `/classes` Classes management
- `/users` Students/Staff management
- `/attendance` Attendance logs
- `/reports` Export CSV/PDF
- `/settings` Geofence & Wi-Fi router IP configuration

## Next Steps
- Wire Firebase Auth in admin (allow admin-only access)
- Implement class/room CRUD with geofence & Wi-Fi IP fields
- Build attendance flows (face recognition, geofence, Wi-Fi validation)
- Add staff location status and map views
- Integrate Jitsi/Agora for live classes
- Add analytics and report exports

## Notes
- For iOS builds, use macOS or Expo Go for testing
- Permissions: Location, Camera, Notifications are required and will be prompted by Expo