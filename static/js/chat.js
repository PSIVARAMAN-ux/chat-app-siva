// Global state
let currentConversationId = null;
let currentOtherUserId = null;
let lastMessageId = 0;
let pollInterval = null;
let isSnapchatMode = false;

// WebRTC and Socket.IO State
let socket;
let localStream;
let peerConnection;
const rtcConfig = {
    iceServers: Array.isArray(window.WEBRTC_ICE_SERVERS) && window.WEBRTC_ICE_SERVERS.length > 0
        ? window.WEBRTC_ICE_SERVERS
        : [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' }
        ]
};
let isVideoCallActive = false;
let currentCallerId = null;
let currentCallId = null;
let pendingOffer = null;
let pendingRemoteIceCandidates = [];
let pendingLocalIceCandidates = [];

// Ringing Sound State
let audioCtx = null;
let ringInterval = null;
let globalConversationRefreshInterval = null;

function getCsrfToken() {
    const metaToken = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content');
    return metaToken || window.CSRF_TOKEN || '';
}

function withCsrfHeaders(headers = {}) {
    const token = getCsrfToken();
    if (!token) return { ...headers };
    return {
        ...headers,
        'X-CSRFToken': token
    };
}

function jsonPostOptions(bodyObj) {
    return {
        method: 'POST',
        headers: withCsrfHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(bodyObj)
    };
}

function getConversationPollIntervalMs() {
    return 15000;
}

function getMessagePollIntervalMs() {
    return 5000;
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function sanitizeMessageText(value) {
    return escapeHtml(value).replace(/\r?\n/g, '<br>');
}

function safeDisplayName(name, fallback = 'Unknown') {
    const normalized = String(name ?? '').trim();
    return normalized || fallback;
}

function safeInitial(name, fallback = '?') {
    const normalized = safeDisplayName(name, '').trim();
    const initial = normalized ? normalized[0].toUpperCase() : fallback;
    return initial;
}

function safeMediaUrl(url) {
    const normalized = String(url ?? '').trim();
    if (!normalized) return '';
    if (normalized.startsWith('/')) return normalized;
    if (/^https?:\/\//i.test(normalized)) return normalized;
    return '';
}

function mediaExtension(url) {
    const safeUrl = safeMediaUrl(url);
    if (!safeUrl) return '';
    const base = safeUrl.split(/[?#]/)[0];
    const lastDot = base.lastIndexOf('.');
    return lastDot === -1 ? '' : base.slice(lastDot + 1).toLowerCase();
}

function isImageMedia(url) {
    return ['jpeg', 'jpg', 'gif', 'png', 'webp'].includes(mediaExtension(url));
}

function isVideoMedia(url) {
    return ['webm', 'mp4'].includes(mediaExtension(url));
}

function isAudioMedia(url) {
    return ['weba', 'mp3', 'wav', 'ogg'].includes(mediaExtension(url));
}

function pickSupportedRecorderMime(candidates) {
    if (!window.MediaRecorder || !Array.isArray(candidates)) return '';
    for (const mimeType of candidates) {
        try {
            if (MediaRecorder.isTypeSupported(mimeType)) {
                return mimeType;
            }
        } catch (error) {
            // Ignore and continue checking remaining candidates.
        }
    }
    return '';
}

function extensionForMime(mimeType, fallbackExt) {
    const normalized = String(mimeType || '').toLowerCase();
    if (normalized.includes('webm')) return 'webm';
    if (normalized.includes('ogg')) return 'ogg';
    if (normalized.includes('wav')) return 'wav';
    if (normalized.includes('mp4')) return 'mp4';
    if (normalized.includes('mpeg')) return 'mp3';
    return fallbackExt;
}

function queueOrAddIceCandidate(candidate) {
    if (!candidate) return;
    if (!peerConnection) {
        pendingRemoteIceCandidates.push(candidate);
        return;
    }
    const remoteDescriptionSet = Boolean(peerConnection.remoteDescription && peerConnection.remoteDescription.type);
    if (!remoteDescriptionSet) {
        pendingRemoteIceCandidates.push(candidate);
        return;
    }
    peerConnection.addIceCandidate(new RTCIceCandidate(candidate)).catch((error) => {
        console.error('Error adding received ice candidate', error);
    });
}

async function flushPendingIceCandidates() {
    if (!peerConnection) return;
    const remoteDescriptionSet = Boolean(peerConnection.remoteDescription && peerConnection.remoteDescription.type);
    if (!remoteDescriptionSet || pendingRemoteIceCandidates.length === 0) return;
    const queued = [...pendingRemoteIceCandidates];
    pendingRemoteIceCandidates = [];
    for (const candidate of queued) {
        try {
            await peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (error) {
            console.error('Error flushing queued ICE candidate', error);
        }
    }
}

function emitLocalIceCandidate(candidate) {
    if (!candidate || !currentCallerId) return;
    if (!currentCallId) {
        pendingLocalIceCandidates.push(candidate);
        return;
    }
    socket.emit('ice-candidate', {
        call_id: currentCallId,
        to: currentCallerId,
        candidate: candidate
    });
}

function flushPendingLocalIceCandidates() {
    if (!socket || !socket.connected || !currentCallId || !currentCallerId || pendingLocalIceCandidates.length === 0) return;
    const queued = [...pendingLocalIceCandidates];
    pendingLocalIceCandidates = [];
    queued.forEach((candidate) => emitLocalIceCandidate(candidate));
}

function attachRemoteStream(stream) {
    if (!stream) return;
    const remoteVideo = document.getElementById('remote-video');
    if (!remoteVideo) return;
    if (remoteVideo.srcObject !== stream) {
        remoteVideo.srcObject = stream;
    }
    remoteVideo.muted = false;
    const playPromise = remoteVideo.play();
    if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch((error) => {
            console.warn('Remote media autoplay was blocked:', error);
        });
    }
}

function startRinging() {
    if (!window.AudioContext && !window.webkitAudioContext) return;
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    
    if (audioCtx.state === 'suspended') audioCtx.resume();

    const playTone = () => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(440, audioCtx.currentTime);
        osc.frequency.setValueAtTime(480, audioCtx.currentTime + 0.2);
        
        gain.gain.setValueAtTime(0.1, audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 1.0);
        
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start();
        osc.stop(audioCtx.currentTime + 1.0);
    };
    
    playTone();
    ringInterval = setInterval(playTone, 2000);
}

function stopRinging() {
    if (ringInterval) {
        clearInterval(ringInterval);
        ringInterval = null;
    }
}

document.addEventListener('DOMContentLoaded', () => {
    socket = io(window.location.origin, {
        transports: ['websocket', 'polling'],
        path: '/socket.io'
    });
    
    socket.on('connect', () => {
        console.log("Socket Connected! SID:", socket.id);
        if (currentConversationId) {
            socket.emit('join-conversation', { conversation_id: currentConversationId });
        }
    });
    socket.on('connect_error', (err) => {
        console.error("Socket Connection Error:", err);
    });

    setupWebRTCSockets();
    setupRealtimeMessageSockets();

    loadConversations();
    setupEventListeners();
    
    // Fallback polling in case socket updates are delayed.
    if (globalConversationRefreshInterval) {
        clearInterval(globalConversationRefreshInterval);
    }
    globalConversationRefreshInterval = setInterval(loadConversations, getConversationPollIntervalMs());
});

function setupEventListeners() {
    const searchInput = document.getElementById('search-users');
    let searchTimeout;
    
    searchInput.addEventListener('input', (e) => {
        clearTimeout(searchTimeout);
        const query = e.target.value.trim();
        
        if (query.length > 0) {
            searchTimeout = setTimeout(() => searchUsers(query), 300);
        } else {
            document.getElementById('search-results').classList.add('hidden');
        }
    });

    const msgForm = document.getElementById('message-form');
    msgForm.addEventListener('submit', (e) => {
        e.preventDefault();
        sendMessage();
    });

    // Mobile Back Button
    document.getElementById('back-to-sidebar').addEventListener('click', () => {
        if (socket && socket.connected && currentConversationId) {
            socket.emit('leave-conversation', { conversation_id: currentConversationId });
        }
        document.querySelector('.chat-app-wrapper').classList.remove('chat-active');
        stopPolling();
        currentConversationId = null;
        currentOtherUserId = null;
    });

    // Snapchat Toggle
    const snapToggleBtn = document.getElementById('snap-toggle');
    snapToggleBtn.addEventListener('click', () => {
        isSnapchatMode = !isSnapchatMode;
        snapToggleBtn.style.color = isSnapchatMode ? 'var(--accent-color)' : 'var(--text-secondary)';
    });
    
    // File / Media Upload
    const attachBtn = document.getElementById('attach-file-btn');
    const fileUploadInput = document.getElementById('file-upload');
    
    attachBtn.addEventListener('click', () => {
        fileUploadInput.click();
    });
    
    fileUploadInput.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file || !currentConversationId) return;
        
        const formData = new FormData();
        formData.append('image', file); // We keep 'image' key as that's what backend expects for all media
        formData.append('conversation_id', currentConversationId);
        formData.append('is_disappearing', isSnapchatMode);
        
        try {
            const res = await fetch('/media/upload', {
                method: 'POST',
                headers: withCsrfHeaders(),
                body: formData
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                throw new Error(data.error || `Upload failed (${res.status})`);
            }
            if (isSnapchatMode) {
                 document.getElementById('snap-toggle').click();
            }
            pollMessages();
        } catch(err) {
            console.error("Upload error", err);
        }
        
        fileUploadInput.value = ''; // Reset
    });
    
    // Microphone Recording Logic
    const micBtn = document.getElementById('mic-btn');
    let mediaRecorder;
    let audioChunks = [];
    let isRecording = false;

    micBtn.addEventListener('mousedown', async () => {
        if (!currentConversationId || isRecording) return;
        if (!window.MediaRecorder) {
            alert("Audio recording is not supported in this browser.");
            return;
        }
        
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            const audioMime = pickSupportedRecorderMime([
                'audio/webm;codecs=opus',
                'audio/webm',
                'audio/ogg;codecs=opus',
                'audio/ogg',
                'audio/mp4'
            ]);
            const recorderOptions = audioMime ? { mimeType: audioMime } : undefined;
            mediaRecorder = recorderOptions ? new MediaRecorder(stream, recorderOptions) : new MediaRecorder(stream);
            audioChunks = [];
            
            mediaRecorder.ondataavailable = e => {
                if (e.data.size > 0) audioChunks.push(e.data);
            };
            
            mediaRecorder.onstop = async () => {
                const recordedMime = mediaRecorder.mimeType || 'audio/webm';
                const audioBlob = new Blob(audioChunks, { type: recordedMime });
                const audioExt = extensionForMime(recordedMime, 'weba');
                const audioFile = new File([audioBlob], `voicememo${Date.now()}.${audioExt}`, { type: recordedMime });
                
                const formData = new FormData();
                formData.append('image', audioFile); 
                formData.append('conversation_id', currentConversationId);
                formData.append('is_disappearing', isSnapchatMode);
                
                micBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>'; // Loading state
                
                try {
                    const res = await fetch('/media/upload', {
                        method: 'POST',
                        headers: withCsrfHeaders(),
                        body: formData
                    });
                    const data = await res.json();
                    if (!res.ok || !data.success) {
                        throw new Error(data.error || `Audio upload failed (${res.status})`);
                    }
                    if (isSnapchatMode) document.getElementById('snap-toggle').click();
                    pollMessages();
                } catch(err) {
                    console.error("Audio Upload error", err);
                } finally {
                    micBtn.innerHTML = '<i class="fas fa-microphone"></i>';
                }
            };
            
            mediaRecorder.start();
            isRecording = true;
            micBtn.style.color = "red";
            micBtn.innerHTML = '<i class="fas fa-microphone-slash"></i>';
            micBtn.title = "Recording... Release to send.";
            
        } catch(err) {
            console.error("Microphone access denied or error:", err);
            alert("Could not access microphone.");
        }
    });

    const stopRecording = () => {
        if (isRecording && mediaRecorder && mediaRecorder.state !== "inactive") {
            mediaRecorder.stop();
            isRecording = false;
            mediaRecorder.stream.getTracks().forEach(track => track.stop()); // release mic
            micBtn.style.color = "var(--text-secondary)";
            micBtn.innerHTML = '<i class="fas fa-microphone"></i>';
            micBtn.title = "Hold to Record Audio";
        }
    };

    micBtn.addEventListener('mouseup', stopRecording);
    micBtn.addEventListener('mouseleave', stopRecording);
    
    // Video Recording Logic
    const videoBtn = document.getElementById('video-btn');
    const videoPreviewDiv = document.getElementById('video-preview-wrapper');
    const videoPreview = document.getElementById('video-preview');
    let videoMediaRecorder;
    let videoChunks = [];
    let isVideoRecording = false;

    videoBtn.addEventListener('mousedown', async () => {
        if (!currentConversationId || isVideoRecording) return;
        if (!window.MediaRecorder) {
            alert("Video recording is not supported in this browser.");
            return;
        }
        
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
            
            // Show preview
            videoPreviewDiv.classList.remove('hidden');
            videoPreview.srcObject = stream;
            
            const videoMime = pickSupportedRecorderMime([
                'video/webm;codecs=vp9,opus',
                'video/webm;codecs=vp8,opus',
                'video/webm',
                'video/mp4'
            ]);
            const videoRecorderOptions = videoMime ? { mimeType: videoMime } : undefined;
            videoMediaRecorder = videoRecorderOptions ? new MediaRecorder(stream, videoRecorderOptions) : new MediaRecorder(stream);
            videoChunks = [];
            
            videoMediaRecorder.ondataavailable = e => {
                if (e.data.size > 0) videoChunks.push(e.data);
            };
            
            videoMediaRecorder.onstop = async () => {
                const recordedMime = videoMediaRecorder.mimeType || 'video/webm';
                const videoBlob = new Blob(videoChunks, { type: recordedMime });
                const videoExt = extensionForMime(recordedMime, 'webm');
                const videoFile = new File([videoBlob], `videomessage${Date.now()}.${videoExt}`, { type: recordedMime });
                
                const formData = new FormData();
                formData.append('image', videoFile); 
                formData.append('conversation_id', currentConversationId);
                formData.append('is_disappearing', isSnapchatMode);
                
                videoBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
                videoPreviewDiv.classList.add('hidden'); // Hide preview
                videoPreview.srcObject = null;
                
                try {
                    const res = await fetch('/media/upload', {
                        method: 'POST',
                        headers: withCsrfHeaders(),
                        body: formData
                    });
                    const data = await res.json();
                    if (!res.ok || !data.success) {
                        throw new Error(data.error || `Video upload failed (${res.status})`);
                    }
                    if (isSnapchatMode) document.getElementById('snap-toggle').click();
                    pollMessages();
                } catch(err) {
                    console.error("Video Upload error", err);
                } finally {
                    videoBtn.innerHTML = '<i class="fas fa-video"></i>';
                }
            };
            
            videoMediaRecorder.start();
            isVideoRecording = true;
            videoBtn.style.color = "red";
            
        } catch(err) {
            console.error("Camera access denied or error:", err);
            alert("Could not access camera/microphone.");
        }
    });

    const stopVideoRecording = () => {
        if (isVideoRecording && videoMediaRecorder && videoMediaRecorder.state !== "inactive") {
            videoMediaRecorder.stop();
            isVideoRecording = false;
            videoMediaRecorder.stream.getTracks().forEach(track => track.stop()); // release camera/mic
            videoBtn.style.color = "var(--text-secondary)";
            videoBtn.innerHTML = '<i class="fas fa-video"></i>';
        }
    };

    videoBtn.addEventListener('mouseup', stopVideoRecording);
    videoBtn.addEventListener('mouseleave', stopVideoRecording);
    
    // Group Chat Modal Logic
    const newGroupBtn = document.getElementById('new-group-btn');
    const groupModal = document.getElementById('create-group-modal');
    const cancelGroupBtn = document.getElementById('cancel-group-btn');
    const submitGroupBtn = document.getElementById('submit-group-btn');
    
    newGroupBtn.addEventListener('click', () => {
        groupModal.classList.remove('hidden');
        loadContactsForGroup();
    });
    
    cancelGroupBtn.addEventListener('click', () => {
        groupModal.classList.add('hidden');
        document.getElementById('group-name-input').value = '';
    });
    
    submitGroupBtn.addEventListener('click', createGroup);

}

// =======================
// API Calls & Logic
// =======================

async function searchUsers(query) {
    try {
        const res = await fetch(`/chat/api/users/search?q=${encodeURIComponent(query)}`);
        const data = await res.json();
        if (!res.ok || data.error) {
            throw new Error(data.error || `Search failed (${res.status})`);
        }
        const users = Array.isArray(data.users) ? data.users : [];
        
        const resultsContainer = document.getElementById('search-results');
        resultsContainer.innerHTML = '';
        
        if (users.length === 0) {
            resultsContainer.innerHTML = '<div class="search-result-item" style="color:var(--text-secondary)">No users found</div>';
        } else {
            users.forEach(user => {
                const username = safeDisplayName(user.username);
                const safeUsername = escapeHtml(username);
                const safeInitialChar = escapeHtml(safeInitial(username));
                const el = document.createElement('div');
                el.className = 'search-result-item';
                el.innerHTML = `
                    <div class="avatar-placeholder small">${safeInitialChar}</div>
                    <span style="margin-left:10px; font-weight:500;">${safeUsername}</span>
                `;
                el.onclick = () => startOrGetConversation(user.id);
                resultsContainer.appendChild(el);
            });
        }
        
        resultsContainer.classList.remove('hidden');
    } catch (err) {
        console.error("Search error", err);
    }
}

async function startOrGetConversation(userId) {
    document.getElementById('search-results').classList.add('hidden');
    document.getElementById('search-users').value = '';
    
    try {
        const res = await fetch('/chat/api/conversations', jsonPostOptions({ target_user_id: userId }));
        const data = await res.json();
        if (!res.ok || data.error || !data.conversation_id) {
            throw new Error(data.error || `Conversation start failed (${res.status})`);
        }
        openChat(data.conversation_id, data.name, userId);
    } catch (err) {
        console.error("Error starting chat", err);
        alert("Could not start chat. Please try again.");
    }
}

async function loadContactsForGroup() {
    const list = document.getElementById('group-contacts-list');
    list.innerHTML = '<div style="text-align:center; color: var(--text-secondary);">Loading contacts...</div>';
    
    try {
        const res = await fetch('/chat/api/users/contacts');
        const data = await res.json();
        if (!res.ok || data.error) {
            throw new Error(data.error || `Contacts load failed (${res.status})`);
        }
        const users = Array.isArray(data.users) ? data.users : [];
        
        list.innerHTML = '';
        if (users.length === 0) {
            list.innerHTML = '<div style="text-align:center; color: var(--text-secondary);">No contacts found</div>';
            return;
        }
        
        users.forEach(user => {
            const username = safeDisplayName(user.username);
            const safeUsername = escapeHtml(username);
            const safeInitialChar = escapeHtml(safeInitial(username));
            const el = document.createElement('div');
            el.style.display = 'flex';
            el.style.alignItems = 'center';
            el.style.padding = '8px';
            el.style.borderBottom = '1px solid var(--border-color)';
            
            el.innerHTML = `
                <input type="checkbox" id="contact-${user.id}" value="${user.id}" class="group-participant-cb" style="margin-right: 10px; width: 18px; height: 18px;">
                <label for="contact-${user.id}" style="display:flex; align-items:center; cursor:pointer; width:100%;">
                    <div class="avatar-placeholder small" style="margin-right: 10px;">${safeInitialChar}</div>
                    <span style="font-weight:500;">${safeUsername}</span>
                </label>
            `;
            list.appendChild(el);
        });
        
    } catch (err) {
        console.error("Error loading contacts", err);
        list.innerHTML = '<div style="text-align:center; color: red;">Failed to load contacts</div>';
    }
}

async function createGroup() {
    const nameInput = document.getElementById('group-name-input').value.trim();
    const checkboxes = document.querySelectorAll('.group-participant-cb:checked');
    
    if (!nameInput) {
        alert("Please enter a group name");
        return;
    }
    
    if (checkboxes.length === 0) {
        alert("Please select at least one participant");
        return;
    }
    
    const participantIds = Array.from(checkboxes).map(cb => parseInt(cb.value));
    
    const submitBtn = document.getElementById('submit-group-btn');
    submitBtn.innerText = "Creating...";
    submitBtn.disabled = true;
    
    try {
        const res = await fetch('/chat/api/groups', jsonPostOptions({
            name: nameInput,
            participant_ids: participantIds
        }));
        
        const data = await res.json();
        
        if (data.error) {
            alert(data.error);
        } else {
            document.getElementById('create-group-modal').classList.add('hidden');
            document.getElementById('group-name-input').value = '';
            loadConversations();
            openChat(data.conversation_id, data.name, null);
        }
    } catch(err) {
        console.error("Error creating group", err);
        alert("Failed to create group");
    } finally {
        submitBtn.innerText = "Create Group";
        submitBtn.disabled = false;
    }
}

async function loadConversations() {
    try {
        const res = await fetch('/chat/api/conversations');
        const data = await res.json();
        if (!res.ok || data.error) {
            throw new Error(data.error || `Conversations load failed (${res.status})`);
        }
        const conversations = Array.isArray(data.conversations) ? data.conversations : [];
        
        const list = document.getElementById('conversations-list');
        list.innerHTML = '';
        
        if (conversations.length === 0) {
            list.innerHTML = '<div style="padding: 20px; text-align: center; color: var(--text-secondary); font-size:14px;">No conversations yet</div>';
            return;
        }

        conversations.forEach(convo => {
            const convoName = safeDisplayName(convo.name);
            const safeConvoName = escapeHtml(convoName);
            const safeInitialChar = escapeHtml(safeInitial(convoName));
            const safeLastMessage = convo.last_message ? escapeHtml(convo.last_message) : 'Start chatting...';
            const el = document.createElement('div');
            el.className = `convo-item ${currentConversationId == convo.id ? 'active' : ''}`;
            
            // formatting time
            const timeStr = convo.last_message_time ? new Date(convo.last_message_time).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) : '';
            
            el.innerHTML = `
                <div class="avatar-placeholder">${safeInitialChar}</div>
                <div class="convo-details">
                    <div class="convo-header">
                        <span class="convo-name">${safeConvoName}</span>
                        <span class="convo-time">${timeStr}</span>
                    </div>
                    <div class="convo-last-msg">${safeLastMessage}</div>
                </div>
            `;
            el.onclick = () => openChat(convo.id, convoName, convo.other_user_id);
            list.appendChild(el);
        });
    } catch (err) {
        console.error("Error loading conversations", err);
    }
}

function openChat(convoId, convoName, otherUserId=null) {
    const safeConvoName = safeDisplayName(convoName);
    const safeInitialChar = safeInitial(safeConvoName);
    if (socket && socket.connected && currentConversationId && currentConversationId !== convoId) {
        socket.emit('leave-conversation', { conversation_id: currentConversationId });
    }
    currentConversationId = convoId;
    currentOtherUserId = otherUserId;
    lastMessageId = 0;
    
    document.getElementById('active-chat-name').innerText = safeConvoName;
    document.getElementById('active-chat-avatar').innerText = safeInitialChar;
    
    // UI Transitions
    document.getElementById('no-chat-selected').classList.add('hidden');
    document.getElementById('active-chat').classList.remove('hidden');
    document.querySelector('.chat-app-wrapper').classList.add('chat-active');
    
    // Highlights active item
    loadConversations();
    
    document.getElementById('chat-messages').innerHTML = ''; // clear old
    
    stopPolling();
    if (socket && socket.connected) {
        socket.emit('join-conversation', { conversation_id: currentConversationId });
    }
    pollMessages();
    pollInterval = setInterval(pollMessages, getMessagePollIntervalMs());
}

async function pollMessages() {
    if (!currentConversationId) return;
    
    try {
        const res = await fetch(`/chat/api/conversations/${currentConversationId}/messages?last_id=${lastMessageId}`);
        const data = await res.json();
        if (!res.ok || data.error) {
            throw new Error(data.error || `Message poll failed (${res.status})`);
        }
        
        if (data.messages && data.messages.length > 0) {
            const container = document.getElementById('chat-messages');
            let isScrolledToBottom = container.scrollHeight - container.clientHeight <= container.scrollTop + 50;
            
            data.messages.forEach(msg => {
                appendMessageToUI(msg);
                lastMessageId = Math.max(lastMessageId, msg.id);
                
                // (Removed auto-viewing for disappearing messages to require user tap)
            });
            
            if (isScrolledToBottom) {
                container.scrollTop = container.scrollHeight;
            }
        }
    } catch (err) {
        console.error("Polling error", err);
    }
}

async function sendMessage() {
    const input = document.getElementById('message-input');
    const content = input.value.trim();
    if (!content) return;
    if (!currentConversationId) return;
    
    input.value = ''; // quick clear
    
    try {
        const res = await fetch(
            `/chat/api/conversations/${currentConversationId}/messages`,
            jsonPostOptions({
                content: content,
                is_disappearing: isSnapchatMode
            })
        );
        const data = await res.json();
        if (!res.ok || data.error || !data.success) {
            input.value = content;
            throw new Error(data.error || `Message send failed (${res.status})`);
        }
        
        if (isSnapchatMode) {
             // Reset snapchat mode after sending
             document.getElementById('snap-toggle').click();
        }
        
        pollMessages(); // Immediately poll after sending
        loadConversations(); // Update left sidebar
    } catch (err) {
        console.error("Error sending", err);
    }
}

function appendMessageToUI(msg) {
    const container = document.getElementById('chat-messages');

    // Prevent duplicates
    if (document.getElementById(`msg-${msg.id}`)) return;

    const el = document.createElement('div');
    el.id = `msg-${msg.id}`;
    el.className = `message ${msg.is_mine ? 'sent' : 'received'}`;

    const safeTextContent = sanitizeMessageText(msg.content);
    const safeMedia = safeMediaUrl(msg.media_url);
    let contentHtml = safeTextContent;
    let iconClass = msg.is_viewed ? 'fas fa-check-double tick read' : 'fas fa-check-double tick';

    if (msg.is_disappearing) {
        if (msg.is_viewed) {
            if (msg.is_mine) {
                contentHtml = `<span style="font-style:italic;color:var(--text-secondary)"><i class="fas fa-ghost"></i> Opened by recipient</span>`;
            } else {
                contentHtml = `<span style="font-style:italic;color:var(--text-secondary)"><i class="fas fa-ghost"></i> Viewed</span>`;
            }
        } else {
            if (msg.is_mine) {
                contentHtml = `<span style="font-style:italic"><i class="fas fa-ghost"></i> Snapshot sent</span>`;
            } else {
                let actualContent = '';
                if (safeMedia) {
                    if (isImageMedia(safeMedia)) {
                        actualContent = `<img src="${safeMedia}" style="max-width:200px; border-radius:10px; display:block;" alt="Media">`;
                    } else if (isVideoMedia(safeMedia)) {
                        actualContent = `<video controls autoplay style="max-width:220px; outline:none; border-radius:10px;"><source src="${safeMedia}">Your browser does not support video</video>`;
                    } else if (isAudioMedia(safeMedia)) {
                        actualContent = `<audio controls autoplay style="max-width:220px; outline:none;"><source src="${safeMedia}">Your browser does not support audio</audio>`;
                    } else {
                        const filename = escapeHtml(safeMedia.split('/').pop() || 'file');
                        actualContent = `<a href="${safeMedia}" target="_blank" rel="noopener noreferrer" style="color:white; text-decoration:underline; display:flex; align-items:center; gap:8px;"><i class="fas fa-file"></i> ${filename}</a>`;
                    }
                }

                actualContent += safeTextContent ? `<div style="margin-top:8px">${safeTextContent}</div>` : '';
                if (!actualContent) actualContent = `<div style="margin-top:8px">No content</div>`;

                const encodedContent = encodeURIComponent(actualContent).replace(/'/g, "%27");
                contentHtml = `<div id="snap-btn-${msg.id}" style="cursor:pointer; background:var(--accent-color); color:white; padding:10px; border-radius:10px; display:inline-block;" onclick="viewSnapshot(${msg.id}, '${encodedContent}')"><i class="fas fa-camera"></i> Tap to view</div>`;
            }
        }
    } else if (safeMedia) {
        if (isImageMedia(safeMedia)) {
            contentHtml = `<img src="${safeMedia}" style="max-width:200px; border-radius:10px; display:block;" alt="Media">` + (safeTextContent ? `<div style="margin-top:8px">${safeTextContent}</div>` : '');
        } else if (isVideoMedia(safeMedia)) {
            contentHtml = `<video controls style="max-width:220px; outline:none; border-radius:10px;"><source src="${safeMedia}">Your browser does not support video</video>` + (safeTextContent ? `<div style="margin-top:8px">${safeTextContent}</div>` : '');
        } else if (isAudioMedia(safeMedia)) {
            contentHtml = `<audio controls style="max-width:220px; outline:none;"><source src="${safeMedia}">Your browser does not support audio</audio>` + (safeTextContent ? `<div style="margin-top:8px">${safeTextContent}</div>` : '');
        } else {
            const filename = escapeHtml(safeMedia.split('/').pop() || 'file');
            contentHtml = `<a href="${safeMedia}" target="_blank" rel="noopener noreferrer" style="color:white; text-decoration:underline; display:flex; align-items:center; gap:8px;"><i class="fas fa-file"></i> ${filename}</a>` + (safeTextContent ? `<div style="margin-top:8px">${safeTextContent}</div>` : '');
        }
    }

    let likesHtml = msg.likes > 0
        ? `<div style="position:absolute; bottom:-10px; right:10px; background:white; border-radius:10px; padding:2px 5px; box-shadow:0 1px 3px rgba(0,0,0,0.2); font-size:12px; color:red;">&#10084;&#65039; ${msg.likes}</div>`
        : '';

    el.innerHTML = `
        <div class="message-bubble" ondblclick="likeMessage(${msg.id})">
            ${contentHtml}
            ${likesHtml}
            <div class="message-info">
                <span>${new Date(msg.created_at).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}</span>
                ${msg.is_mine ? `<i class="${iconClass}"></i>` : ''}
            </div>
        </div>
    `;

    container.appendChild(el);
}

function stopPolling() {
    if (pollInterval) {
        clearInterval(pollInterval);
        pollInterval = null;
    }
}

function toggleTheme() {
    document.body.classList.toggle('dark-mode');
    document.body.classList.toggle('light-mode');
    const thm = document.body.classList.contains('dark-mode') ? 'dark' : 'light';
    localStorage.setItem('chatify_theme', thm);
}

async function markMessageViewed(msgId, durationMs = 5000) {
    try {
        const res = await fetch(`/chat/api/messages/${msgId}/read`, {
            method: 'POST',
            headers: withCsrfHeaders()
        });
        if (!res.ok) return;
        // The message UI for snaps could update locally
        setTimeout(() => {
            const el = document.getElementById(`msg-${msgId}`);
            if (el) {
                el.innerHTML = `<div class="message-bubble"><span style="font-style:italic;color:var(--text-secondary)"><i class="fas fa-ghost"></i> Viewed</span></div>`;
            }
        }, durationMs); // Disappear after dynamic viewing duration
    } catch (e) { }
}

async function likeMessage(msgId) {
    try {
        const res = await fetch(`/chat/api/messages/${msgId}/like`, {
            method: 'POST',
            headers: withCsrfHeaders()
        });
        const data = await res.json();
        if (!res.ok || data.error) return;
        // Optimistic UI update could be done, but we'll let polling or just reload handle it simply
        const el = document.getElementById(`msg-${msgId}`);
        if(el) {
           let bubble = el.querySelector('.message-bubble');
           // append or update heart
           let existingHeart = bubble.querySelector('div[style*="background:white"]');
           if(!existingHeart) {
               const likes = Number.isFinite(Number(data.likes)) ? Number(data.likes) : 1;
               bubble.innerHTML += `<div style="position:absolute; bottom:-10px; right:10px; background:white; border-radius:10px; padding:2px 5px; box-shadow:0 1px 3px rgba(0,0,0,0.2); font-size:12px; color:red;">&#10084;&#65039; ${likes}</div>`;
            }
        }
    } catch(e) {}
}

window.viewSnapshot = function(msgId, encodedContent, mediaType = '') {
    const btn = document.getElementById(`snap-btn-${msgId}`);
    if (!btn) return;
    
    let durationDecider = 5000; // default 5s for images/text
    let helperText = "Disappearing in 5s...";
    
    // Check if the content contains an audio or video tag to give it more time
    const decodedContent = decodeURIComponent(encodedContent);
    if (decodedContent.includes('<video') || decodedContent.includes('<audio')) {
        durationDecider = 30000; // Give media 30 seconds before it poofs
        helperText = "Disappearing in 30s...";
    }
    
    // Replace button with actual content
    btn.outerHTML = `<div>${decodedContent}</div><div style="font-size:10px; color:var(--text-secondary); margin-top:5px;"><i class="fas fa-stopwatch"></i> ${helperText}</div>`;
    
    // Mark as viewed on server and trigger UI change later
    markMessageViewed(msgId, durationDecider);
}

function setupRealtimeMessageSockets() {
    socket.on('new-message', (payload) => {
        if (!payload || typeof payload !== 'object') return;
        const conversationId = Number(payload.conversation_id);
        const message = payload.message;
        if (!conversationId || !message) return;

        if (currentConversationId && Number(currentConversationId) === conversationId) {
            appendMessageToUI(message);
            lastMessageId = Math.max(lastMessageId, Number(message.id) || 0);
            const container = document.getElementById('chat-messages');
            if (container) {
                const nearBottom = container.scrollHeight - container.clientHeight <= container.scrollTop + 80;
                if (nearBottom) {
                    container.scrollTop = container.scrollHeight;
                }
            }
        }
        loadConversations();
    });

    socket.on('message-liked', (payload) => {
        if (!payload || typeof payload !== 'object') return;
        const msgId = Number(payload.message_id);
        const likes = Number(payload.likes);
        if (!msgId || !Number.isFinite(likes)) return;
        const el = document.getElementById(`msg-${msgId}`);
        if (!el) return;
        const bubble = el.querySelector('.message-bubble');
        if (!bubble) return;
        const existingHeart = bubble.querySelector('div[style*="background:white"]');
        const heartHtml = `<div style="position:absolute; bottom:-10px; right:10px; background:white; border-radius:10px; padding:2px 5px; box-shadow:0 1px 3px rgba(0,0,0,0.2); font-size:12px; color:red;">&#10084;&#65039; ${likes}</div>`;
        if (existingHeart) {
            existingHeart.outerHTML = heartHtml;
        } else {
            bubble.innerHTML += heartHtml;
        }
    });

    socket.on('message-read', (payload) => {
        if (!payload || typeof payload !== 'object') return;
        const msgId = Number(payload.message_id);
        if (!msgId) return;
        const el = document.getElementById(`msg-${msgId}`);
        if (!el) return;
        const tick = el.querySelector('.tick');
        if (tick) {
            tick.className = 'fas fa-check-double tick read';
        }
    });

    socket.on('conversation-updated', () => {
        loadConversations();
    });
}

// ==========================================
// WebRTC and Socket.IO Logic
// ==========================================
function setupWebRTCSockets() {
    socket.on('call-initiated', (data) => {
        if (!data || typeof data !== 'object') return;
        currentCallId = data.call_id || currentCallId;
        flushPendingLocalIceCandidates();
    });

    socket.on('call-made', async (data) => {
        // data: {call_id, offer, caller_id, caller_name, is_video}
        currentCallId = data.call_id || null;
        currentCallerId = Number(data.caller_id) || null;
        isVideoCallActive = Boolean(data.is_video);
        pendingOffer = data.offer || null;
        pendingRemoteIceCandidates = [];
        pendingLocalIceCandidates = [];
        
        document.getElementById('caller-name-display').innerText = data.caller_name || "Unknown";
        document.getElementById('incoming-call-modal').classList.remove('hidden');
        
        startRinging();
    });

    socket.on('answer-made', async (data) => {
        stopRinging();
        currentCallId = data?.call_id || currentCallId;
        if (peerConnection) {
            try {
                await peerConnection.setRemoteDescription(new RTCSessionDescription(data.answer));
                await flushPendingIceCandidates();
                document.getElementById('active-call-status').innerText = "Connected";
            } catch (error) {
                console.error('Failed to process answer', error);
                endCall(false);
            }
        }
    });

    socket.on('ice-candidate', async (data) => {
        if (data?.call_id && currentCallId && data.call_id !== currentCallId) return;
        if (!data?.candidate) return;
        queueOrAddIceCandidate(data.candidate);
    });

    socket.on('call-rejected', () => {
        endCall(false);
        alert("Call was declined.");
    });
    
    socket.on('end-call', (data) => {
        const reason = data?.reason || 'Call ended by peer';
        endCall(false);
        if (reason) {
            document.getElementById('active-call-status').innerText = '';
            if (reason !== 'Call ended') {
                alert(reason);
            }
        }
    });

    socket.on('call-timeout', (data) => {
        endCall(false);
        alert(data?.reason || "Call timed out.");
    });
    
    socket.on('call-failed', (data) => {
        alert(data.reason || "Call failed due to an unknown error.");
        endCall(false);
    });
}

// Set up UI listeners for calling
document.addEventListener('DOMContentLoaded', () => {
    // Buttons in Header
    document.getElementById('voice-call-btn').addEventListener('click', () => initiateCall(false));
    document.getElementById('video-call-btn').addEventListener('click', () => initiateCall(true));
    
    // Incoming Call Modal Buttons
    document.getElementById('accept-call-btn').addEventListener('click', acceptCall);
    document.getElementById('decline-call-btn').addEventListener('click', () => {
        stopRinging();
        document.getElementById('incoming-call-modal').classList.add('hidden');
        if (currentCallerId && currentCallId) {
            socket.emit('call-rejected', { to: currentCallerId, call_id: currentCallId });
        }
        currentCallId = null;
        currentCallerId = null;
        pendingOffer = null;
        pendingRemoteIceCandidates = [];
        pendingLocalIceCandidates = [];
    });
    
    // Active Call End Button
    document.getElementById('end-call-btn').addEventListener('click', () => endCall(true));
});

// Since we need the opponent's ID to call them, we can get it from the backend 
// via an API call or assume global currentOtherUserId if set.
async function getTargetUserIdForCall() {
    if (!currentConversationId) return null;
    if (currentOtherUserId) return currentOtherUserId;
    
    return null;
}

async function initiateCall(isVideo) {
    if (!socket || !socket.connected) {
        alert("Not connected to the live chat server. Please wait or refresh the page.");
        return;
    }
    if (currentCallId) {
        alert("A call is already in progress.");
        return;
    }
    const targetUserId = await getTargetUserIdForCall();
    if (!targetUserId) {
        alert("Could not determine who to call. Group calls are not supported yet.");
        return;
    }
    
    isVideoCallActive = isVideo;
    currentCallerId = targetUserId;
    currentCallId = null;
    pendingOffer = null;
    pendingRemoteIceCandidates = [];
    pendingLocalIceCandidates = [];
    
    document.getElementById('active-call-overlay').classList.remove('hidden');
    document.getElementById('active-call-status').innerText = "Calling...";
    
    try {
        await setupRealTimeConnection();
        
        const offer = await peerConnection.createOffer();
        await peerConnection.setLocalDescription(offer);
        
        socket.emit('call-user', {
            user_to_call: targetUserId,
            offer: offer,
            is_video: isVideo
        });
        
        startRinging();
    } catch (err) {
        console.error("Call initiation aborted:", err);
    }
}

async function acceptCall() {
    stopRinging();
    document.getElementById('incoming-call-modal').classList.add('hidden');
    document.getElementById('active-call-overlay').classList.remove('hidden');
    document.getElementById('active-call-status').innerText = "Connecting...";
    
    await setupRealTimeConnection();
    
    if (pendingOffer) {
        await peerConnection.setRemoteDescription(new RTCSessionDescription(pendingOffer));
        await flushPendingIceCandidates();
        const answer = await peerConnection.createAnswer();
        await peerConnection.setLocalDescription(answer);
        
        socket.emit('make-answer', {
            call_id: currentCallId,
            answer: answer,
            to: currentCallerId
        });
        
        pendingOffer = null;
    }
}

async function setupRealTimeConnection() {
    try {
        localStream = await navigator.mediaDevices.getUserMedia({ 
            video: isVideoCallActive, 
            audio: true 
        });
        
        const localVideo = document.getElementById('local-video');
        localVideo.srcObject = localStream;
        if(!isVideoCallActive) localVideo.style.display = 'none';
        else localVideo.style.display = 'block';
        
        peerConnection = new RTCPeerConnection(rtcConfig);
        
        // Add local stream tracks to PC
        localStream.getTracks().forEach(track => {
            peerConnection.addTrack(track, localStream);
        });
        
        // Handle incoming ICE candidates
        peerConnection.onicecandidate = event => {
            if (!event.candidate) return;
            emitLocalIceCandidate(event.candidate);
        };
        
        // Handle incoming media stream
        peerConnection.ontrack = event => {
            const remoteStream = Array.isArray(event.streams) && event.streams.length > 0
                ? event.streams[0]
                : null;

            if (remoteStream) {
                attachRemoteStream(remoteStream);
            } else {
                const remoteVideo = document.getElementById('remote-video');
                const stream = remoteVideo && remoteVideo.srcObject instanceof MediaStream
                    ? remoteVideo.srcObject
                    : new MediaStream();
                stream.addTrack(event.track);
                attachRemoteStream(stream);
            }
            document.getElementById('active-call-status').innerText = ""; // Hide Calling text once connected
        };
        
    } catch(err) {
        console.error("Error setting up WebRTC", err);
        alert("Could not access camera or microphone. Error: " + err.message);
        endCall();
        throw err;
    }
}

function endCall(emitSignal = true) {
    stopRinging();
    if (emitSignal && currentCallerId && currentCallId) {
        socket.emit('end-call', { to: currentCallerId, call_id: currentCallId });
    }
    
    if (peerConnection) {
        peerConnection.close();
        peerConnection = null;
    }
    
    if (localStream) {
        localStream.getTracks().forEach(track => track.stop());
        localStream = null;
    }
    
    document.getElementById('local-video').srcObject = null;
    document.getElementById('remote-video').srcObject = null;
    
    document.getElementById('active-call-overlay').classList.add('hidden');
    document.getElementById('incoming-call-modal').classList.add('hidden');
    
    currentCallerId = null;
    currentCallId = null;
    pendingOffer = null;
    pendingRemoteIceCandidates = [];
    pendingLocalIceCandidates = [];
    isVideoCallActive = false;
    document.getElementById('active-call-status').innerText = "";
}

