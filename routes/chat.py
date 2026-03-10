from flask import Blueprint, render_template, request, jsonify, current_app
from flask_login import login_required, current_user
from models import db, User, Conversation, Message, user_conversation
from extensions import socketio

chat_bp = Blueprint('chat', __name__)

def _get_json_payload():
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}

def _to_int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _conversation_participant_ids(conversation):
    return [participant.id for participant in conversation.participants]


def _is_user_in_conversation(conversation_id, user_id):
    match = db.session.query(user_conversation.c.conversation_id).filter(
        user_conversation.c.conversation_id == conversation_id,
        user_conversation.c.user_id == user_id,
    ).first()
    return match is not None


def _serialize_message(message, viewer_user_id):
    return {
        'id': message.id,
        'content': message.content,
        'media_url': message.media_url,
        'is_mine': message.sender_id == viewer_user_id,
        'is_viewed': message.is_viewed,
        'is_disappearing': message.is_disappearing,
        'likes': message.likes,
        'created_at': message.created_at.isoformat(),
    }


def _emit_conversation_updated(conversation, user_ids=None):
    targets = user_ids if user_ids is not None else _conversation_participant_ids(conversation)
    payload = {'conversation_id': conversation.id}
    for user_id in targets:
        socketio.emit('conversation-updated', payload, room=f'user:{user_id}')


def _emit_new_message(conversation, message):
    for user_id in _conversation_participant_ids(conversation):
        socketio.emit(
            'new-message',
            {
                'conversation_id': conversation.id,
                'message': _serialize_message(message, user_id),
            },
            room=f'user:{user_id}',
        )

@chat_bp.route('/')
@login_required
def index():
    return render_template(
        'chat.html',
        webrtc_ice_servers=current_app.config.get('WEBRTC_ICE_SERVERS', []),
    )

@chat_bp.route('/api/users/contacts')
@login_required
def get_contacts():
    # Return all users except current user
    users = User.query.filter(User.id != current_user.id).all()
    return jsonify({
        'users': [{'id': u.id, 'username': u.username} for u in users]
    })

@chat_bp.route('/api/users/search')
@login_required
def search_users():
    query = request.args.get('q', '').strip()
    if not query:
        return jsonify({'users': []})
        
    users = User.query.filter(User.username.ilike(f'%{query}%'), User.id != current_user.id).limit(10).all()
    return jsonify({
        'users': [{'id': u.id, 'username': u.username} for u in users]
    })

@chat_bp.route('/api/conversations', methods=['GET'])
@login_required
def get_conversations():
    # Fetch user's conversations
    conversations = current_user.conversations
    result = []
    
    for convo in conversations:
        other_user = None

        # Determine name if it's 1-on-1
        name = convo.name
        if not convo.is_group:
            other_user = next((u for u in convo.participants if u.id != current_user.id), None)
            name = other_user.username if other_user else 'Unknown'
        elif not name:
            name = 'Group Chat'
             
        last_msg = Message.query.filter_by(conversation_id=convo.id).order_by(Message.created_at.desc()).first()
        
        result.append({
            'id': convo.id,
            'is_group': convo.is_group,
            'name': name,
            'other_user_id': other_user.id if other_user else None,
            'last_message': last_msg.content if last_msg else '',
            'last_message_time': (last_msg.created_at.isoformat() if last_msg else convo.created_at.isoformat()) if convo.created_at else '',
        })
        
    # Sort by recent message
    result.sort(key=lambda x: x['last_message_time'], reverse=True)
    return jsonify({'conversations': result})

@chat_bp.route('/api/conversations', methods=['POST'])
@login_required
def start_conversation():
    data = _get_json_payload()
    target_user_id = _to_int(data.get('target_user_id'))

    if target_user_id is None:
        return jsonify({'error': 'target_user_id must be an integer'}), 400
    if target_user_id == current_user.id:
        return jsonify({'error': 'You cannot start a conversation with yourself'}), 400
    
    target_user = db.session.get(User, target_user_id)
    if not target_user:
        return jsonify({'error': 'User not found'}), 404
         
    # Check if 1-on-1 convo already exists
    # Find conversation where both are participants and is_group == False
    for convo in current_user.conversations:
        if not convo.is_group and target_user in convo.participants:
            return jsonify({'conversation_id': convo.id, 'name': target_user.username})
            
    # Create new conversation
    new_convo = Conversation(is_group=False)
    new_convo.participants.extend([current_user, target_user])
    db.session.add(new_convo)
    db.session.commit()
    _emit_conversation_updated(new_convo)
    
    return jsonify({'conversation_id': new_convo.id, 'name': target_user.username})

@chat_bp.route('/api/groups', methods=['POST'])
@login_required
def create_group():
    data = _get_json_payload()
    group_name = (data.get('name') or '').strip()
    participant_ids = data.get('participant_ids', [])
    
    if not group_name:
        return jsonify({'error': 'Group name is required'}), 400
         
    if not participant_ids or not isinstance(participant_ids, list):
        return jsonify({'error': 'Participants are required'}), 400

    clean_participant_ids = []
    for pid in participant_ids:
        pid_int = _to_int(pid)
        if pid_int is None:
            return jsonify({'error': 'participant_ids must contain only integers'}), 400
        if pid_int != current_user.id:
            clean_participant_ids.append(pid_int)

    clean_participant_ids = list(set(clean_participant_ids))
    if not clean_participant_ids:
        return jsonify({'error': 'At least one valid participant is required'}), 400
         
    users = User.query.filter(User.id.in_(clean_participant_ids)).all()
    if len(users) != len(clean_participant_ids):
        return jsonify({'error': 'Invalid participants'}), 400
          
    new_group = Conversation(is_group=True, name=group_name)
    new_group.participants.append(current_user)
    new_group.participants.extend(users)
    
    db.session.add(new_group)
    db.session.commit()
    
    # Refresh to ensure created_at is populated
    db.session.refresh(new_group)
    _emit_conversation_updated(new_group)
    
    return jsonify({'conversation_id': new_group.id, 'name': group_name})

@chat_bp.route('/api/conversations/<int:convo_id>/messages', methods=['GET'])
@login_required
def get_messages(convo_id):
    convo = Conversation.query.get_or_404(convo_id)
    if not _is_user_in_conversation(convo_id, current_user.id):
        return jsonify({'error': 'Unauthorized'}), 403
         
    last_id = _to_int(request.args.get('last_id', 0))
    if last_id is None or last_id < 0:
        return jsonify({'error': 'last_id must be a non-negative integer'}), 400

    messages = Message.query.filter(
        Message.conversation_id == convo_id,
        Message.id > last_id
    ).order_by(Message.created_at.asc()).all()
    
    # Mark messages as received/viewed if not by me (WhatsApp feature)
    did_update = False
    for msg in messages:
        if msg.sender_id != current_user.id and not msg.is_viewed:
            if not msg.is_disappearing: # We handle read receipt normally
                msg.is_viewed = True
                did_update = True
    
    if did_update:
        db.session.commit()
    
    result = [{
        'id': m.id,
        'content': m.content,
        'media_url': m.media_url,
        'is_mine': m.sender_id == current_user.id,
        'is_viewed': m.is_viewed,
        'is_disappearing': m.is_disappearing,
        'likes': m.likes,
        'created_at': m.created_at.isoformat()
    } for m in messages]
    
    return jsonify({'messages': result})

@chat_bp.route('/api/conversations/<int:convo_id>/messages', methods=['POST'])
@login_required
def send_message(convo_id):
    convo = Conversation.query.get_or_404(convo_id)
    if not _is_user_in_conversation(convo_id, current_user.id):
        return jsonify({'error': 'Unauthorized'}), 403
         
    data = _get_json_payload()
    raw_content = data.get('content')
    content = raw_content.strip() if isinstance(raw_content, str) else ''
    media_url = data.get('media_url')
    media_url = media_url.strip() if isinstance(media_url, str) else None
    is_disappearing = bool(data.get('is_disappearing', False))
    
    if not content and not media_url:
        return jsonify({'error': 'Message empty'}), 400
         
    msg = Message(
        content=content,
        media_url=media_url,
        sender_id=current_user.id,
        conversation_id=convo_id,
        is_disappearing=is_disappearing
    )
    db.session.add(msg)
    
    # Update current user last seen
    current_user.last_seen = db.func.now()
    
    db.session.commit()
    _emit_new_message(convo, msg)
    _emit_conversation_updated(convo)
    
    return jsonify({'success': True, 'message_id': msg.id})

@chat_bp.route('/api/messages/<int:msg_id>/read', methods=['POST'])
@login_required
def mark_read(msg_id):
    msg = Message.query.get_or_404(msg_id)
    if msg.sender_id != current_user.id and _is_user_in_conversation(msg.conversation_id, current_user.id):
        msg.is_viewed = True
        db.session.commit()
        socketio.emit(
            'message-read',
            {'conversation_id': msg.conversation_id, 'message_id': msg.id},
            room=f'user:{msg.sender_id}',
        )
    return jsonify({'success': True})

@chat_bp.route('/api/messages/<int:msg_id>/like', methods=['POST'])
@login_required
def like_message(msg_id):
    msg = Message.query.get_or_404(msg_id)
    if _is_user_in_conversation(msg.conversation_id, current_user.id):
        msg.likes += 1
        db.session.commit()
        for user_id in _conversation_participant_ids(msg.conversation):
            socketio.emit(
                'message-liked',
                {
                    'conversation_id': msg.conversation_id,
                    'message_id': msg.id,
                    'likes': msg.likes,
                },
                room=f'user:{user_id}',
            )
        return jsonify({'success': True, 'likes': msg.likes})
    return jsonify({'error': 'Unauthorized'}), 403
