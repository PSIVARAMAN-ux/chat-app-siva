# Chat App Siva

A Flask-based messaging application built around authenticated users and real-time communication. The project combines Flask blueprints for authentication, chat and media routes with Flask-SocketIO for live events. It also includes WebRTC-oriented calling support and deployment notes for Render.

## Features

- User authentication and session management with Flask-Login
- Database integration through Flask-SQLAlchemy
- Real-time socket events using Flask-SocketIO
- Chat, media and authentication routes organized as blueprints
- CSRF protection for state-changing HTTP requests
- Configurable PostgreSQL connection and deployment settings
- WebRTC call configuration documented in the deployment guide

## Tech stack

- Python, Flask
- Flask-Login, Flask-SQLAlchemy, Flask-WTF
- Flask-SocketIO and python-socketio
- PostgreSQL with psycopg
- Gunicorn for deployment

## Run locally

Requires Python 3.11+ (use a version supported by the pinned dependencies) and a database configured for the app.

```bash
git clone https://github.com/sivacs-tech/chat-app-siva.git
cd chat-app-siva
python -m venv .venv
```

Activate the environment:

```bash
# Windows PowerShell
.venv\Scripts\Activate.ps1

# macOS / Linux
source .venv/bin/activate
```

Install dependencies:

```bash
pip install -r requirements.txt
```

Set the environment variables required by `config.py` before starting the app. At minimum, configure a strong `SECRET_KEY` and a valid `DATABASE_URL`; configure the Socket.IO allowed origin to match your local app URL. Never commit credentials.

Start the development server:

```bash
python app.py
```

The default local port is `5000`. Open http://127.0.0.1:5000.

## Deployment

The repository includes `render.yaml`, `DEPLOYMENT.md`, and environment-variable guidance. Follow [DEPLOYMENT.md](DEPLOYMENT.md) for Render configuration, database setup and a manual verification checklist.

For reliable voice/video calling across restrictive networks, a correctly configured TURN server may be required; STUN-only connectivity is not guaranteed.

## Project structure

- `app.py` — application factory, extension setup and blueprint registration
- `config.py` — application configuration
- `models.py` — database models
- `routes/` — authentication, chat, media and socket handlers
- `templates/` and `static/` — web interface assets
- `test_sockets.py`, `test_workflow.py` — test scripts

## Testing

Test scripts are included, but run them in your own configured environment before relying on a release. Verify registration/login, messaging between two users, socket updates and calling on multiple network types.

## Security notes

Use environment variables for secrets, restrict CORS origins to trusted domains, use HTTPS in production, and configure TURN credentials securely. This README describes the repository structure; deployment and end-to-end behavior should be verified against the current environment.
