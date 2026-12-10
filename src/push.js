const { admin, db } = require('./firebase');
const { traceCall } = require('./calling/v2/diagnostics');
const { listPushDevices } = require('./pushDevices');

const APP_URL = process.env.APP_URL;
const PULSE_ANDROID_PACKAGE = 'com.pulsemessenger.chat';

async function sendPush(uid, notification, data = {}, options = {}) {
  try {
    const userDoc = await db.collection('users').doc(uid).get();
    if (!userDoc.exists) {
      tracePushResult(options, 'USER_NOT_FOUND');
      return pushResult('USER_NOT_FOUND');
    }
    const userData = userDoc.data();
    const allDevices = options.nativeAndroidOnly
      ? await listPushDevices(uid, { transport: 'fcm_native', platform: 'android' })
      : [];
    const excludedInstallationIds = new Set(options.excludeInstallationIds || []);
    const excludedTokens = new Set(options.excludeTokens || []);
    const devices = allDevices.filter(device => !excludedInstallationIds.has(device.installationId));
    const legacyTokens = options.nativeAndroidOnly ? [] : [
      ...(Array.isArray(userData.fcmTokens) ? userData.fcmTokens : []),
      ...(userData.fcmToken ? [userData.fcmToken] : []),
    ];
    const tokens = [...new Set([...devices.map((device) => device.token), ...legacyTokens])]
      .filter(token => !excludedTokens.has(token));
    if (!tokens.length) {
      tracePushResult(
        options,
        options.nativeAndroidOnly ? 'NO_NATIVE_TOKENS' : 'NO_TOKENS',
        { tokenCount: 0 },
      );
      return pushResult(options.nativeAndroidOnly ? 'NO_NATIVE_TOKENS' : 'NO_TOKENS');
    }
    const stringData = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)]));
    const message = {
      tokens,
      data: stringData,
      android: {
        priority: options.androidPriority || 'normal',
        ...(options.androidTtlMs ? { ttl: options.androidTtlMs } : {}),
      },
      webpush: { fcmOptions: { link: APP_URL } },
    };
    if (notification) {
      message.notification = notification;
      message.android.notification = {
        channelId: 'pulse_messages',
        priority: 'default',
        visibility: 'public',
        sound: 'default',
      };
    }
    const response = await admin.messaging().sendEachForMulticast(message);
    const toRemove = [];
    response.responses.forEach((r, i) => {
      if (!r.success) {
        const code = r.error?.code;
        if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
          toRemove.push(tokens[i]);
        }
      }
    });
    if (toRemove.length) {
      await Promise.all(devices
        .filter((device) => toRemove.includes(device.token))
        .map((device) => device.ref.delete()));
      const updates = { fcmTokens: admin.firestore.FieldValue.arrayRemove(...toRemove) };
      if (toRemove.includes(userData.fcmToken)) updates.fcmToken = admin.firestore.FieldValue.delete();
      await db.collection('users').doc(uid).update(updates).catch(e => console.warn('FCM token cleanup mislukt:', e.message));
    }
    tracePushResult(options, response.failureCount ? 'PARTIAL' : 'SENT', {
      tokenCount: tokens.length,
      successCount: response.successCount,
      failureCount: response.failureCount,
    });
    console.log(`📬 Push → ${uid}: ${response.successCount}/${tokens.length} bezorgd`);
    return pushResult(response.failureCount ? 'PARTIAL' : 'SENT', {
      tokenCount: tokens.length,
      successCount: response.successCount,
      failureCount: response.failureCount,
    });
  } catch (e) {
    tracePushResult(options, 'FAILED');
    console.warn(`Push mislukt voor ${uid}:`, e.message);
    return pushResult('FAILED');
  }
}

async function sendReleaseUpdatePush({ latestVersionCode, versionName }) {
  const devicesSnapshot = await db.collection('pushDevices')
    .where('transport', '==', 'fcm_native')
    .where('platform', '==', 'android')
    .get();
  const devices = devicesSnapshot.docs
    .map((doc) => ({ ref: doc.ref, ...doc.data() }))
    .filter((device) => typeof device.token === 'string' && device.token.trim());
  const tokens = [...new Set(devices.map((device) => device.token.trim()))];
  const data = {
    type: 'pulse_app_update',
    latestVersionCode: String(latestVersionCode),
    versionName,
    packageName: PULSE_ANDROID_PACKAGE,
  };
  let successCount = 0;
  let failureCount = 0;
  const staleTokens = new Set();

  for (let offset = 0; offset < tokens.length; offset += 500) {
    const batch = tokens.slice(offset, offset + 500);
    const result = await admin.messaging().sendEachForMulticast({
      tokens: batch,
      data,
      android: { priority: 'high' },
    });
    successCount += result.successCount;
    failureCount += result.failureCount;
    result.responses.forEach((response, index) => {
      const code = response.error?.code;
      if (!response.success && (
        code === 'messaging/registration-token-not-registered'
        || code === 'messaging/invalid-registration-token'
      )) staleTokens.add(batch[index]);
    });
  }

  if (staleTokens.size) {
    await Promise.all(devices
      .filter((device) => staleTokens.has(device.token))
      .map((device) => device.ref.delete()));
  }
  console.log(`📣 Release-updatepush ${versionName} (${latestVersionCode}): ${successCount}/${tokens.length} bezorgd`);
  return {
    tokenCount: tokens.length,
    successCount,
    failureCount,
    staleTokenCount: staleTokens.size,
  };
}

function pushResult(status, counts = {}) {
  const successCount = counts.successCount || 0;
  return {
    status,
    delivered: successCount > 0,
    tokenCount: counts.tokenCount || 0,
    successCount,
    failureCount: counts.failureCount || 0,
  };
}

function tracePushResult(options, status, counts = {}) {
  if (!options.traceSessionId) return;
  traceCall(options.traceEvent || 'FCM_SENT', {
    sessionId: options.traceSessionId,
    status,
    ...counts,
  });
}

async function callProfile(uid) {
  const fallback = { displayName: 'Pulse-gebruiker', photoURL: '' };
  if (!uid) return fallback;
  try {
    const snapshot = await db.collection('users').doc(uid).get();
    if (!snapshot.exists) return fallback;
    const user = snapshot.data() || {};
    const candidate = [user.displayName, user.name, user.username]
      .find((value) => typeof value === 'string' && value.trim());
    let photoURL = '';
    if (typeof user.photoURL === 'string' && user.photoURL.length <= 2_048) {
      try {
        const parsed = new URL(user.photoURL);
        if (parsed.protocol === 'https:') photoURL = parsed.toString();
      } catch {
        photoURL = '';
      }
    }
    return {
      displayName: candidate ? candidate.trim().slice(0, 160) : fallback.displayName,
      photoURL,
    };
  } catch (error) {
    console.warn(`Bellerprofiel ophalen mislukt voor ${uid}:`, error.message);
    return fallback;
  }
}

async function sendMessagePush({
  recipientUid,
  senderUid,
  senderDisplayName,
  conversationId,
  messageId,
  body,
  sentAtMs = Date.now(),
}) {
  if (!recipientUid || !senderUid || !conversationId || !messageId) return;
  const [sender, nativeDevices] = await Promise.all([
    callProfile(senderUid),
    listPushDevices(recipientUid, { transport: 'fcm_native', platform: 'android' }),
  ]);
  const displayName = (typeof senderDisplayName === 'string' && senderDisplayName.trim())
    ? senderDisplayName.trim().slice(0, 160)
    : sender.displayName;
  const notificationBody = (typeof body === 'string' && body.trim())
    ? body.trim().slice(0, 500)
    : 'Nieuw bericht';
  const nativeTokens = [...new Set(nativeDevices.map(device => device.token).filter(Boolean))];
  const nativeData = {
    type: 'pulse_message',
    convId: conversationId,
    messageId,
    senderUid,
    senderDisplayName: displayName,
    senderPhotoURL: sender.photoURL,
    body: notificationBody,
    sentAt: sentAtMs,
  };

  const [nativeResult, compatibleResult] = await Promise.all([
    sendPush(recipientUid, null, nativeData, {
      androidPriority: 'high',
      nativeAndroidOnly: true,
    }),
    sendPush(
      recipientUid,
      { title: displayName, body: notificationBody },
      { convId: conversationId },
      { excludeTokens: nativeTokens },
    ),
  ]);
  return { native: nativeResult, compatible: compatibleResult };
}

async function sendFriendRequestPush({
  recipientUid,
  requestId,
  senderUid,
  senderDisplayName,
  senderPhotoUrl = '',
}) {
  if (!recipientUid || !requestId || !senderUid || !senderDisplayName) return;
  const nativeDevices = await listPushDevices(recipientUid, {
    transport: 'fcm_native',
    platform: 'android',
  });
  const nativeTokens = [...new Set(nativeDevices.map((device) => device.token).filter(Boolean))];
  const body = `${senderDisplayName} heeft je een vriendschapsverzoek gestuurd.`;
  const nativeData = {
    type: 'friend_request',
    recipientUid,
    requestId,
    senderUid,
    senderDisplayName,
    senderPhotoURL: senderPhotoUrl,
    body,
  };

  const [nativeResult, compatibleResult] = await Promise.all([
    sendPush(recipientUid, null, nativeData, {
      androidPriority: 'high',
      nativeAndroidOnly: true,
    }),
    sendPush(
      recipientUid,
      { title: 'Pulse - Nieuwe uitnodiging', body },
      { type: 'friend_request', requestId },
      { excludeTokens: nativeTokens },
    ),
  ]);
  return { native: nativeResult, compatible: compatibleResult };
}

async function sendFriendRequestOutcomePush({
  recipientUid,
  requestId,
  actorDisplayName,
  outcome,
}) {
  if (!recipientUid || !requestId || !actorDisplayName || !['accepted', 'declined'].includes(outcome)) return;
  const nativeDevices = await listPushDevices(recipientUid, {
    transport: 'fcm_native',
    platform: 'android',
  });
  const nativeTokens = [...new Set(nativeDevices.map((device) => device.token).filter(Boolean))];
  const verb = outcome === 'accepted' ? 'geaccepteerd' : 'geweigerd';
  const body = `${actorDisplayName} heeft je vriendschapsverzoek ${verb}.`;
  const nativeData = {
    type: 'friend_request_result',
    recipientUid,
    requestId,
    actorDisplayName,
    outcome,
    body,
  };

  const [nativeResult, compatibleResult] = await Promise.all([
    sendPush(recipientUid, null, nativeData, {
      androidPriority: 'high',
      nativeAndroidOnly: true,
    }),
    sendPush(
      recipientUid,
      { title: 'Pulse', body },
      { type: 'friend_request_result', requestId, outcome },
      { excludeTokens: nativeTokens },
    ),
  ]);
  return { native: nativeResult, compatible: compatibleResult };
}

async function sendIncomingCallPush(session) {
  if (!session?.sessionId || !session?.callerUid || !session?.calleeUid) return;
  traceCall('FCM_SEND_REQUESTED', {
    sessionId: session.sessionId,
    state: session.state,
    revision: session.revision,
  });
  const caller = await callProfile(session.callerUid);
  return sendPush(session.calleeUid, null, {
    type: 'calling_v2_incoming',
    protocolVersion: session.protocolVersion || 2,
    sessionId: session.sessionId,
    callerDisplayName: caller.displayName,
    callerPhotoURL: caller.photoURL,
    mediaType: session.mediaType === 'video' ? 'video' : 'audio',
  }, {
    androidPriority: 'high',
    androidTtlMs: 30 * 1000,
    nativeAndroidOnly: true,
    traceSessionId: session.sessionId,
  });
}

async function sendTerminalCallPush(session) {
  if (!session?.sessionId || session.state !== 'ENDED' || !session.callerUid || !session.calleeUid) return;
  traceCall('FCM_TERMINAL_SEND_REQUESTED', {
    sessionId: session.sessionId,
    state: session.state,
    revision: session.revision,
  });
  const data = {
    type: 'calling_v2_terminal',
    protocolVersion: session.protocolVersion || 2,
    sessionId: session.sessionId,
    state: session.state,
    revision: session.revision,
    terminalReason: session.terminalReason || 'unknown',
    mediaType: session.mediaType === 'video' ? 'video' : 'audio',
  };
  const caller = session.terminalReason === 'missed'
    ? await callProfile(session.callerUid)
    : null;
  return Promise.all([session.callerUid, session.calleeUid].map((uid) => {
    const recipientData = uid === session.calleeUid && caller
      ? {
          ...data,
          peerUid: session.callerUid,
          peerDisplayName: caller.displayName,
          peerPhotoURL: caller.photoURL,
          showMissedNotification: session.terminalReason === 'missed',
        }
      : data;
    return sendPush(uid, null, recipientData, {
      androidPriority: 'high',
      androidTtlMs: 60 * 1000,
      nativeAndroidOnly: true,
      traceSessionId: session.sessionId,
      traceEvent: 'FCM_TERMINAL_SENT',
    });
  }));
}

async function sendCallTakenElsewherePush(session) {
  if (!session?.sessionId || !session?.calleeUid || !session?.acceptedInstallationId) return;
  traceCall('FCM_TAKEN_ELSEWHERE_SEND_REQUESTED', {
    sessionId: session.sessionId,
    state: session.state,
    revision: session.revision,
  });
  return sendPush(session.calleeUid, null, {
    type: 'calling_v2_taken_elsewhere',
    protocolVersion: session.protocolVersion || 2,
    sessionId: session.sessionId,
    revision: session.revision,
    acceptedInstallationId: session.acceptedInstallationId,
  }, {
    androidPriority: 'high',
    androidTtlMs: 60 * 1000,
    nativeAndroidOnly: true,
    excludeInstallationIds: [session.acceptedInstallationId],
    traceSessionId: session.sessionId,
    traceEvent: 'FCM_TAKEN_ELSEWHERE_SENT',
  });
}

// Official announcements are public Pulse system messages, never private E2EE content.
// A user can opt out with notificationPreferences.announcements = false.
async function sendAnnouncementPush({ announcementId, title, body, type, audience = 'all' }) {
  const users = await db.collection('users').get();
  const recipients = users.docs
    .filter((doc) => {
      const user = doc.data() || {};
      const matchesAudience = audience === 'all' || user.role === audience;
      return matchesAudience && user.notificationPreferences?.announcements !== false;
    })
    .map((doc) => doc.id);
  const results = await Promise.all(recipients.map(async (uid) => {
    const data = {
      type: 'pulse_announcement',
      announcementId,
      announcementType: type,
      open: 'pulse_system_chat',
      title: title.slice(0, 120),
      body: body.slice(0, 500),
    };
    // Native Android receives a data-only message. PulseMessagingService can
    // then render the notification even when the WebView is fully closed.
    const nativeDevices = await listPushDevices(uid, { transport: 'fcm_native', platform: 'android' });
    const nativeTokens = [...new Set(nativeDevices.map((device) => device.token).filter(Boolean))];
    const [native, compatible] = await Promise.all([
      sendPush(uid, null, data, { androidPriority: 'high', nativeAndroidOnly: true }),
      sendPush(uid, { title: 'Pulse', body: title.slice(0, 120) }, data, {
        androidPriority: 'high', excludeTokens: nativeTokens,
      }),
    ]);
    return [native, compatible];
  }));
  return {
    recipientCount: recipients.length,
    sentCount: results.filter((perRecipient) => perRecipient.some((result) => result?.status === 'SENT' || result?.status === 'PARTIAL')).length,
  };
}

module.exports = {
  sendPush,
  sendReleaseUpdatePush,
  sendMessagePush,
  sendFriendRequestPush,
  sendFriendRequestOutcomePush,
  sendIncomingCallPush,
  sendTerminalCallPush,
  sendCallTakenElsewherePush,
  sendAnnouncementPush,
};
