import sys
import uuid
import re

import requests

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


def register_and_login(session, username):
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
    assert_ok(res.status_code == 200, f'User registration failed for {username}: status={res.status_code}')
    assert_ok('/chat' in res.url, f'User {username} is not logged in after registration')


def test_workflow():
    print("Testing Workflow...")

    user_a_name = f'testuserA_{uuid.uuid4().hex[:6]}'
    user_b_name = f'testuserB_{uuid.uuid4().hex[:6]}'

    session_a = requests.Session()
    session_b = requests.Session()

    # 1) Register users
    print(f"Registering User A ({user_a_name})...")
    register_and_login(session_a, user_a_name)
    print(f"Registering User B ({user_b_name})...")
    register_and_login(session_b, user_b_name)
    csrf_a = fetch_csrf_token(session_a, '/chat/')

    # 2) Search users (A finds B)
    print("Searching for users...")
    res = session_a.get(f'{BASE_URL}/chat/api/users/search?q={user_b_name}', timeout=TIMEOUT_SECONDS)
    assert_ok(res.status_code == 200, f'User search failed: status={res.status_code}')
    body = res.json()
    print("Search results for B:", body)
    assert_ok(body.get('users'), 'User B was not found in search results')
    user_b_id = body['users'][0]['id']

    # 3) Create/get conversation
    res = session_a.post(
        f'{BASE_URL}/chat/api/conversations',
        json={'target_user_id': user_b_id},
        headers={'X-CSRFToken': csrf_a},
        timeout=TIMEOUT_SECONDS,
    )
    assert_ok(res.status_code == 200, f'Start conversation failed: status={res.status_code}')
    convo = res.json()
    print("Started Conversation:", convo)
    convo_id = convo.get('conversation_id')
    assert_ok(convo_id is not None, 'conversation_id missing from response')

    # 4) Send message
    print("Sending message from A to B...")
    res = session_a.post(
        f'{BASE_URL}/chat/api/conversations/{convo_id}/messages',
        json={'content': 'Hello from User A!'},
        headers={'X-CSRFToken': csrf_a},
        timeout=TIMEOUT_SECONDS,
    )
    assert_ok(res.status_code == 200, f'Send message failed: status={res.status_code}')
    send_result = res.json()
    print("Send Message result:", send_result)
    assert_ok(send_result.get('success') is True, 'Message send API did not return success=true')

    # 5) User B fetches messages
    print("Polling messages for User B...")
    res = session_b.get(
        f'{BASE_URL}/chat/api/conversations/{convo_id}/messages',
        timeout=TIMEOUT_SECONDS,
    )
    assert_ok(res.status_code == 200, f'Fetch messages failed: status={res.status_code}')
    fetched = res.json()
    print("User B fetched messages:", fetched)
    messages = fetched.get('messages', [])
    assert_ok(len(messages) > 0, 'No messages returned for User B')
    assert_ok(messages[-1].get('content') == 'Hello from User A!', 'Latest message content mismatch')

    print("Test Workflow Completed.")


if __name__ == '__main__':
    try:
        test_workflow()
    except Exception as exc:
        print(f"Workflow test failed: {exc}")
        sys.exit(1)
