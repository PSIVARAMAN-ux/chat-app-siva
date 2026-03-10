import os
from flask import Flask, redirect, request, url_for
from config import Config
from models import db, User
from flask_login import LoginManager
from extensions import socketio, csrf

# Initialize Login Manager
login_manager = LoginManager()
login_manager.login_view = 'auth.login'

def create_app():
    app = Flask(__name__)
    app.config.from_object(Config)

    # Initialize extensions
    db.init_app(app)
    login_manager.init_app(app)
    csrf.init_app(app)
    socketio.init_app(
        app,
        cors_allowed_origins=app.config.get('SOCKETIO_CORS_ALLOWED_ORIGINS', []),
        message_queue=app.config.get('SOCKETIO_MESSAGE_QUEUE'),
    )

    protected_prefixes = ('/auth/', '/chat/api/', '/media/')

    @app.before_request
    def enforce_csrf():
        if request.method not in {'POST', 'PUT', 'PATCH', 'DELETE'}:
            return
        path = request.path or ''
        if path.startswith('/socket.io'):
            return
        if path.startswith(protected_prefixes):
            csrf.protect()

    @login_manager.user_loader
    def load_user(user_id):
        try:
            return db.session.get(User, int(user_id))
        except (TypeError, ValueError):
            return None

    # Import and register blueprints
    from routes.auth import auth_bp
    from routes.chat import chat_bp
    from routes.media import media_bp
    from routes.sockets import register_sockets
    
    app.register_blueprint(auth_bp, url_prefix='/auth')
    app.register_blueprint(chat_bp, url_prefix='/chat')
    app.register_blueprint(media_bp, url_prefix='/media')
    
    register_sockets(socketio)

    @app.route('/')
    def index():
        return redirect(url_for('chat.index'))

    # Create tables
    with app.app_context():
        db.create_all()

    return app

app = create_app()

if __name__ == '__main__':
    debug_mode = os.environ.get('FLASK_DEBUG', '0') == '1'
    port = int(os.environ.get('PORT', 5000))
    socketio.run(app, host='127.0.0.1', debug=debug_mode, port=port, allow_unsafe_werkzeug=True)
