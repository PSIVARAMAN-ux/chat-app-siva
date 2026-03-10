import sys
import time
import uuid
import re

import requests
import socketio

BASE_URL = 'http://127.0.0.1:5000'
TIMEOUT_SECONDS = 10
CSRF_PATTERNS = [
    re.compile(r'name="csrf-token" content="([^"]+)"'),
    re.compile(r'name="csrf_token" value="([^"]+)"'),
]


def assert_ok(condition, message):
    if not condition:
        raise RuntimeError(message)


def extract_csrf_token(html_text):
    for pattern in CSRF_PATTERNS:
        match = pattern.search(html_text or '')
        if match:
            return match.group(1)
    return None


def fetch_csrf_token(session, path):
    res = session.get(f'{BASE_URL}{path}', timeout=TIMEOUT_SECONDS)
    assert_ok(res.status_code == 200, f'Failed to load CSRF source page {path}: status={res.status_code}')
    token = extract_csrf_token(res.text)
    assert_ok(token is not None, f'CSRF token not found on {path}')
    return token


def test_sockets():
    print("Testing WebSockets...")

    # 1) Register an authenticated user session
    session = requests.Session()
    username = f"socketUser_{uuid.uuid4().hex[:6]}"
    csrf_token = fetch_csrf_token(session, '/auth/register')
    res = session.post(
        f'{BASE_URL}/auth/register',
        data={
            'csrf_token': csrf_token,
            'username': username,
            'password': 'password123',
        },
        timeout=TIMEOUT_SECONDS,
    )
    assert_ok(res.status_code == 200, f'Registration failed: status={res.status_code}')
    assert_ok('/chat' in res.url, 'Socket test user is not logged in')
    print("Session Cookies:", session.cookies.get_dict())

    # 2) Use the same authenticated HTTP session for Socket.IO handshake
    sio = socketio.Client(http_session=session)
    events = {'connected': False, 'call_failed': False}

    @sio.event
    def connect():
        events['connected'] = True
        print("Socket connection established!")

    @sio.event
    def disconnect():
        print("Socket disconnected!")

    @sio.on('call-failed')
    def on_call_failed(data):
        events['call_failed'] = True
        print("Received call-failed as expected:", data)

    sio.connect(BASE_URL, wait_timeout=TIMEOUT_SECONDS)
    assert_ok(events['connected'], 'Socket did not connect')

    # 3) Emit call-user to a fake target and expect call-failed
    print("Emitting call-user to a fake user ID...")
    sio.emit('call-user', {'user_to_call': 99999, 'offer': {}, 'is_video': True})

    deadline = time.time() + 5
    while time.time() < deadline and not events['call_failed']:
        time.sleep(0.1)

    sio.disconnect()
    assert_ok(events['call_failed'], 'Expected call-failed event was not received')
    print("Socket test complete.")


if __name__ == '__main__':
    try:
        test_sockets()
    except Exception as exc:
        print(f"Socket test failed: {exc}")
        sys.exit(1)
