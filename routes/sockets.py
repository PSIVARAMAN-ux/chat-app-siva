import uuid

from flask import current_app, request
from flask_login import current_user
from flask_socketio import emit, join_room, leave_room

from models import db, Conversation, user_conversation

# user_id -> set[sid]
active_users = {}
# sid -> user_id
sid_to_user = {}
# call_id -> call metadata
active_calls = {}
# user_id -> call_id
user_call_state = {}


def _user_room(user_id):
    return f'user:{user_id}'


def _conversation_room(conversation_id):
    return f'conversation:{conversation_id}'


def _get_authenticated_user_id():
    try:
        if not current_user.is_authenticated:
            return None
        return current_user.id
    except Exception:
        return None


def _safe_int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _is_user_online(user_id):
    return bool(active_users.get(user_id))


def _get_user_call_id(user_id):
    call_id = user_call_state.get(user_id)
    if call_id and call_id in active_calls:
        return call_id
    user_call_state.pop(user_id, None)
    return None


def _find_peer(call, user_id):
    if call['caller_id'] == user_id:
        return call['callee_id']
    if call['callee_id'] == user_id:
        return call['caller_id']
    return None


def _resolve_call_id(provided_call_id, sender_id=None, target_id=None):
    if isinstance(provided_call_id, str) and provided_call_id in active_calls:
        call = active_calls[provided_call_id]
        if sender_id is not None and sender_id not in (call['caller_id'], call['callee_id']):
            return None
        if target_id is not None and target_id not in (call['caller_id'], call['callee_id']):
            return None
        return provided_call_id

    if sender_id is not None:
        active_id = _get_user_call_id(sender_id)
        if active_id:
            call = active_calls.get(active_id)
            if call and (target_id is None or target_id in (call['caller_id'], call['callee_id'])):
                return active_id
    return None


def _clear_call(call_id):
    call = active_calls.pop(call_id, None)
    if not call:
        return None
    for user_id in (call['caller_id'], call['callee_id']):
        if user_call_state.get(user_id) == call_id:
            user_call_state.pop(user_id, None)
    return call


def _users_share_conversation(caller_id, target_id):
    caller_conversations = db.session.query(user_conversation.c.conversation_id).filter(
        user_conversation.c.user_id == caller_id
    )
    match = db.session.query(user_conversation.c.conversation_id).filter(
        user_conversation.c.user_id == target_id,
        user_conversation.c.conversation_id.in_(caller_conversations),
    ).first()
    return match is not None


def _emit_to_user(socketio, user_id, event_name, payload):
    socketio.emit(event_name, payload, room=_user_room(user_id))


def _call_timeout_worker(socketio, call_id, timeout_seconds):
    socketio.sleep(timeout_seconds)
    call = active_calls.get(call_id)
    if not call or call.get('status') != 'ringing':
        return

    _clear_call(call_id)
    payload = {'call_id': call_id, 'reason': 'No answer'}
    _emit_to_user(socketio, call['caller_id'], 'call-timeout', payload)
    _emit_to_user(socketio, call['callee_id'], 'call-timeout', payload)


def _join_user_room(user_id):
    join_room(_user_room(user_id))


def _leave_user_room(user_id):
    leave_room(_user_room(user_id))


def register_sockets(socketio):
    @socketio.on('connect')
    def handle_connect(auth=None):
        try:
            print(f"SOCKET CONNECT ATTEMPT sid={request.sid}", flush=True)
            user_id = _get_authenticated_user_id()
            if not user_id:
                print(f"SOCKET CONNECT REJECTED sid={request.sid} unauthenticated", flush=True)
                return False

            active_users.setdefault(user_id, set()).add(request.sid)
            sid_to_user[request.sid] = user_id
            _join_user_room(user_id)
            print(f"User {user_id} connected with SID {request.sid}", flush=True)
            return True
        except Exception as exc:
            print(f"SOCKET CONNECT ERROR sid={request.sid} error={exc}", flush=True)
            return False

    @socketio.on('disconnect')
    def handle_disconnect():
        user_id = sid_to_user.pop(request.sid, None)
        if not user_id:
            return

        user_sids = active_users.get(user_id)
        if user_sids:
            user_sids.discard(request.sid)
            if not user_sids:
                active_users.pop(user_id, None)
        _leave_user_room(user_id)
        print(f"User {user_id} disconnected and socket context cleared.")

        # If user was in an active call, end it for the peer.
        active_call_id = _get_user_call_id(user_id)
        if not active_call_id:
            return

        call = _clear_call(active_call_id)
        if not call:
            return
        peer_id = _find_peer(call, user_id)
        if peer_id:
            _emit_to_user(
                socketio,
                peer_id,
                'end-call',
                {
                    'ender_id': user_id,
                    'call_id': active_call_id,
                    'reason': 'Peer disconnected',
                },
            )

    @socketio.on('join-conversation')
    def handle_join_conversation(data):
        user_id = _get_authenticated_user_id()
        if not user_id or not isinstance(data, dict):
            return

        conversation_id = _safe_int(data.get('conversation_id'))
        if conversation_id is None:
            return

        convo = db.session.get(Conversation, conversation_id)
        if not convo:
            return
        is_member = db.session.query(user_conversation.c.conversation_id).filter(
            user_conversation.c.conversation_id == conversation_id,
            user_conversation.c.user_id == user_id,
        ).first()
        if not is_member:
            return

        join_room(_conversation_room(conversation_id))

    @socketio.on('leave-conversation')
    def handle_leave_conversation(data):
        if not isinstance(data, dict):
            return
        conversation_id = _safe_int(data.get('conversation_id'))
        if conversation_id is None:
            return
        leave_room(_conversation_room(conversation_id))

    @socketio.on('call-user')
    def handle_call_user(data):
        caller_id = _get_authenticated_user_id()
        if not caller_id:
            emit('call-failed', {'reason': 'Authentication required'}, room=request.sid)
            return

        if not isinstance(data, dict):
            emit('call-failed', {'reason': 'Invalid call payload'}, room=request.sid)
            return

        target_id = _safe_int(data.get('user_to_call'))
        if target_id is None:
            emit('call-failed', {'reason': 'Target user is invalid'}, room=request.sid)
            return
        if target_id == caller_id:
            emit('call-failed', {'reason': 'You cannot call yourself'}, room=request.sid)
            return
        if not _users_share_conversation(caller_id, target_id):
            emit('call-failed', {'reason': 'Calling is allowed only with existing contacts'}, room=request.sid)
            return
        if not _is_user_online(target_id):
            emit('call-failed', {'reason': 'User is currently offline or unavailable.'}, room=request.sid)
            return
        if _get_user_call_id(caller_id) or _get_user_call_id(target_id):
            emit('call-failed', {'reason': 'User is busy on another call'}, room=request.sid)
            return

        offer = data.get('offer')
        is_video = bool(data.get('is_video', True))
        call_id = uuid.uuid4().hex
        timeout_seconds = int(current_app.config.get('CALL_TIMEOUT_SECONDS', 30))

        active_calls[call_id] = {
            'caller_id': caller_id,
            'callee_id': target_id,
            'status': 'ringing',
            'is_video': is_video,
        }
        user_call_state[caller_id] = call_id
        user_call_state[target_id] = call_id

        emit('call-initiated', {'call_id': call_id, 'target_id': target_id}, room=request.sid)
        _emit_to_user(
            socketio,
            target_id,
            'call-made',
            {
                'call_id': call_id,
                'offer': offer,
                'caller_id': caller_id,
                'caller_name': current_user.username,
                'is_video': is_video,
            },
        )

        socketio.start_background_task(_call_timeout_worker, socketio, call_id, timeout_seconds)

    @socketio.on('make-answer')
    def handle_make_answer(data):
        responder_id = _get_authenticated_user_id()
        if not responder_id:
            emit('call-failed', {'reason': 'Authentication required'}, room=request.sid)
            return

        if not isinstance(data, dict):
            emit('call-failed', {'reason': 'Invalid answer payload'}, room=request.sid)
            return

        target_id = _safe_int(data.get('to'))
        if target_id is None:
            emit('call-failed', {'reason': 'Target user is invalid'}, room=request.sid)
            return

        call_id = _resolve_call_id(data.get('call_id'), responder_id, target_id)
        if not call_id:
            emit('call-failed', {'reason': 'Call session was not found'}, room=request.sid)
            return

        call = active_calls.get(call_id)
        if not call or call['callee_id'] != responder_id or call['caller_id'] != target_id:
            emit('call-failed', {'reason': 'Invalid call session'}, room=request.sid)
            return

        call['status'] = 'connected'
        _emit_to_user(
            socketio,
            target_id,
            'answer-made',
            {'call_id': call_id, 'answer': data.get('answer'), 'responder_id': responder_id},
        )

    @socketio.on('ice-candidate')
    def handle_ice_candidate(data):
        sender_id = _get_authenticated_user_id()
        if not sender_id or not isinstance(data, dict):
            return

        target_id = _safe_int(data.get('to'))
        if target_id is None:
            return

        call_id = _resolve_call_id(data.get('call_id'), sender_id, target_id)
        if not call_id:
            return

        call = active_calls.get(call_id)
        if not call:
            return
        if sender_id not in (call['caller_id'], call['callee_id']):
            return
        if target_id not in (call['caller_id'], call['callee_id']):
            return

        _emit_to_user(
            socketio,
            target_id,
            'ice-candidate',
            {'call_id': call_id, 'candidate': data.get('candidate'), 'sender_id': sender_id},
        )

    @socketio.on('call-rejected')
    def handle_call_rejected(data):
        responder_id = _get_authenticated_user_id()
        if not responder_id or not isinstance(data, dict):
            return

        target_id = _safe_int(data.get('to'))
        if target_id is None:
            return

        call_id = _resolve_call_id(data.get('call_id'), responder_id, target_id)
        if not call_id:
            return

        call = active_calls.get(call_id)
        if not call or call['callee_id'] != responder_id:
            return

        _clear_call(call_id)
        _emit_to_user(
            socketio,
            target_id,
            'call-rejected',
            {'call_id': call_id, 'responder_id': responder_id},
        )

    @socketio.on('end-call')
    def handle_end_call(data):
        ender_id = _get_authenticated_user_id()
        if not ender_id or not isinstance(data, dict):
            return

        target_id = _safe_int(data.get('to'))
        if target_id is None:
            return

        call_id = _resolve_call_id(data.get('call_id'), ender_id, target_id)
        if not call_id:
            return

        call = active_calls.get(call_id)
        if not call or ender_id not in (call['caller_id'], call['callee_id']):
            return

        _clear_call(call_id)
        _emit_to_user(
            socketio,
            target_id,
            'end-call',
            {'call_id': call_id, 'ender_id': ender_id, 'reason': 'Call ended'},
        )
