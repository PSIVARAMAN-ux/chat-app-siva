import os
import secrets
from flask import Blueprint, request, jsonify, current_app, url_for
from flask_login import login_required, current_user
from models import db, Conversation, Message, user_conversation
from extensions import socketio

media_bp = Blueprint('media', __name__)

ALLOWED_EXTENSIONS = {
    'png', 'jpg', 'jpeg', 'gif', 'webp', # Images
    'pdf', 'doc', 'docx', 'txt', 'xls', 'xlsx', 'zip', # Documents
    'weba', 'webm', 'mp3', 'wav', 'ogg', 'mp4' # Audio and Video
}

ALLOWED_MIME_TYPES = {
    'png': {'image/png'},
    'jpg': {'image/jpeg'},
    'jpeg': {'image/jpeg'},
    'gif': {'image/gif'},
    'webp': {'image/webp'},
    'pdf': {'application/pdf'},
    'doc': {'application/msword', 'application/octet-stream'},
    'docx': {'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip'},
    'txt': {'text/plain'},
    'xls': {'application/vnd.ms-excel', 'application/octet-stream'},
    'xlsx': {'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/zip'},
    'zip': {'application/zip', 'application/x-zip-compressed'},
    'weba': {'audio/webm', 'audio/ogg'},
    'webm': {'video/webm', 'audio/webm'},
    'mp3': {'audio/mpeg'},
    'wav': {'audio/wav', 'audio/x-wav', 'audio/wave'},
    'ogg': {'audio/ogg', 'video/ogg'},
    'mp4': {'video/mp4', 'audio/mp4'},
}

SIGNATURES = {
    'png': [b'\x89PNG\r\n\x1a\n'],
    'jpg': [b'\xff\xd8\xff'],
    'jpeg': [b'\xff\xd8\xff'],
    'gif': [b'GIF87a', b'GIF89a'],
    'pdf': [b'%PDF-'],
    'zip': [b'PK\x03\x04'],
    'docx': [b'PK\x03\x04'],
    'xlsx': [b'PK\x03\x04'],
    'webm': [b'\x1a\x45\xdf\xa3'],
    'weba': [b'\x1a\x45\xdf\xa3', b'OggS'],
    'ogg': [b'OggS'],
    'wav': [b'RIFF'],
    'mp3': [b'ID3'],
}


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


def _emit_new_media_message(conversation, message):
    for user_id in _conversation_participant_ids(conversation):
        socketio.emit(
            'new-message',
            {
                'conversation_id': conversation.id,
                'message': _serialize_message(message, user_id),
            },
            room=f'user:{user_id}',
        )
        socketio.emit(
            'conversation-updated',
            {'conversation_id': conversation.id},
            room=f'user:{user_id}',
        )


def _is_valid_mime(ext, mimetype):
    normalized = (mimetype or '').split(';', 1)[0].strip().lower()
    allowed = ALLOWED_MIME_TYPES.get(ext, set())
    if not allowed:
        return False
    if normalized in allowed:
        return True
    if ext == 'txt' and normalized.startswith('text/'):
        return True
    return False


def _has_valid_signature(ext, header_bytes):
    if ext == 'webp':
        return len(header_bytes) >= 12 and header_bytes.startswith(b'RIFF') and header_bytes[8:12] == b'WEBP'
    if ext == 'mp4':
        return len(header_bytes) >= 12 and header_bytes[4:8] == b'ftyp'
    if ext == 'wav':
        return len(header_bytes) >= 12 and header_bytes.startswith(b'RIFF') and header_bytes[8:12] == b'WAVE'
    if ext == 'mp3':
        return header_bytes.startswith(b'ID3') or (
            len(header_bytes) >= 2 and header_bytes[0] == 0xFF and (header_bytes[1] & 0xE0) == 0xE0
        )
    signatures = SIGNATURES.get(ext)
    if not signatures:
        # Some office legacy binary formats are hard to signature-check reliably here.
        return True
    return any(header_bytes.startswith(sig) for sig in signatures)


def _is_safe_upload(file_obj, ext):
    if not _is_valid_mime(ext, file_obj.mimetype):
        return False
    head = file_obj.stream.read(32)
    file_obj.stream.seek(0)
    return _has_valid_signature(ext, head)

def allowed_file(filename):
    return '.' in filename and \
           filename.rsplit('.', 1)[1].lower() in ALLOWED_EXTENSIONS

@media_bp.route('/upload', methods=['POST'])
@login_required
def upload_file():
    if 'image' not in request.files:
        return jsonify({'error': 'No file part'}), 400
        
    file = request.files['image']
    convo_id = request.form.get('conversation_id')
    is_disappearing = request.form.get('is_disappearing') == 'true'
    
    if file.filename == '':
        return jsonify({'error': 'No selected file'}), 400
        
    if not convo_id:
        return jsonify({'error': 'No conversation ID'}), 400

    try:
        convo_id = int(convo_id)
    except (TypeError, ValueError):
        return jsonify({'error': 'Invalid conversation ID'}), 400

    convo = db.session.get(Conversation, convo_id)
    if not convo:
        return jsonify({'error': 'Conversation not found'}), 404

    if not _is_user_in_conversation(convo.id, current_user.id):
        return jsonify({'error': 'Unauthorized'}), 403
        
    if file and allowed_file(file.filename):
        # Generate random filename to prevent collision
        ext = file.filename.rsplit('.', 1)[1].lower()
        if not _is_safe_upload(file, ext):
            return jsonify({'error': 'File failed security validation'}), 400
        random_hex = secrets.token_hex(8)
        filename = f"{random_hex}.{ext}"
        
        # Ensure upload dir exists
        upload_path = os.path.join(current_app.root_path, current_app.config['UPLOAD_FOLDER'])
        os.makedirs(upload_path, exist_ok=True)
        
        file_path = os.path.join(upload_path, filename)
        file.save(file_path)
        
        media_url = url_for('static', filename=f'uploads/{filename}')
        
        # Create message with media
        msg = Message(
            content='',
            media_url=media_url,
            sender_id=current_user.id,
            conversation_id=convo.id,
            is_disappearing=is_disappearing
        )
        db.session.add(msg)
        
        current_user.last_seen = db.func.now()
        db.session.commit()
        _emit_new_media_message(convo, msg)
        
        return jsonify({'success': True, 'message_id': msg.id, 'media_url': media_url})
        
    return jsonify({'error': 'Invalid file type'}), 400
