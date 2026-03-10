from flask_sqlalchemy import SQLAlchemy
from flask_login import UserMixin
from datetime import datetime

db = SQLAlchemy()

# Association table between users and conversations (for group chats or 1-on-1)
user_conversation = db.Table('user_conversation',
    db.Column('user_id', db.Integer, db.ForeignKey('user.id')),
    db.Column('conversation_id', db.Integer, db.ForeignKey('conversation.id'))
)

class User(db.Model, UserMixin):
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(80), unique=True, nullable=False)
    password_hash = db.Column(db.String(128), nullable=False)
    avatar_url = db.Column(db.String(200), default="default_avatar.png")
    last_seen = db.Column(db.DateTime, default=datetime.utcnow)
    
    # Relationships
    messages = db.relationship('Message', backref='sender', lazy=True)
    conversations = db.relationship('Conversation', secondary=user_conversation, backref=db.backref('participants', lazy='dynamic'))

    def __repr__(self):
        return f'<User {self.username}>'

class Conversation(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    is_group = db.Column(db.Boolean, default=False)
    name = db.Column(db.String(100), nullable=True) # Used if it's a group
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    
    # Relationships
    messages = db.relationship('Message', backref='conversation', lazy=True, order_by="Message.created_at.asc()")

class Message(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    content = db.Column(db.Text, nullable=True) # Text content, can be empty if it's just media
    media_url = db.Column(db.String(255), nullable=True) # For Instagram-style media
    is_disappearing = db.Column(db.Boolean, default=False) # Snapchat style
    is_viewed = db.Column(db.Boolean, default=False) # WhatsApp style ticks / Snapchat destruct trigger
    likes = db.Column(db.Integer, default=0) # Instagram style double tap
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    
    # Foreign Keys
    sender_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False)
    conversation_id = db.Column(db.Integer, db.ForeignKey('conversation.id'), nullable=False)
