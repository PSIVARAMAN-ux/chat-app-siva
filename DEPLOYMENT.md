# Render Deployment Guide

Last verified: March 10, 2026

This project is live on Render and uses:
- Python `3.14.3` (from `render.yaml`)
- Gunicorn (`gthread` worker)
- PostgreSQL via `DATABASE_URL`

## 1. Push Updates
Render deploys from GitHub. For every change:

```bash
git add .
git commit -m "Your change message"
git push origin main
```

## 2. Deploy on Render
1. Open your Render Web Service.
2. Click **Manual Deploy -> Deploy latest commit** (or use Auto Deploy).
3. Wait for **Deploy live**.

Expected startup logs:
- `Starting gunicorn`
- `Listening at: http://0.0.0.0:<PORT>`
- `Your service is live`

## 3. Environment Variables
Required:
- `SECRET_KEY` (set in Render, never commit real value)
- `SOCKETIO_CORS_ALLOWED_ORIGINS` (your final app URL)
- `DATABASE_URL` (Render PostgreSQL internal URL)

Recommended:
- `WEBRTC_ICE_SERVERS`
  - STUN-only:
    ```text
    [{"urls":"stun:stun.l.google.com:19302"},{"urls":"stun:stun1.l.google.com:19302"}]
    ```
  - STUN + TURN (better reliability across mobile networks):
    ```text
    [{"urls":"stun:stun.l.google.com:19302"},{"urls":["turn:TURN_HOST:3478?transport=udp","turn:TURN_HOST:3478?transport=tcp"],"username":"TURN_USER","credential":"TURN_PASS"}]
    ```
- `CALL_TIMEOUT_SECONDS=30`
- `SOCKETIO_MESSAGE_QUEUE` (only if scaling to multiple instances)

## 4. Verification Checklist
1. Register/login works.
2. Chat send/receive works between two users.
3. Real-time socket updates work.
4. Voice/video calling tested on at least two network types.

Notes:
- STUN-only can fail on strict NAT/mobile networks.
- Add TURN later for production-grade call reliability.

## 5. Release Tag Procedure
When stable and tested:

```bash
git add deployment.txt DEPLOYMENT.md render_env_template.txt
git commit -m "docs: align deployment guide and production checklist"
git tag -a v1.0.0-stable -m "Stable Render deployment baseline (2026-03-10)"
git push origin main
git push origin v1.0.0-stable
```
