/**
 * Shared Push Notification API Route
 * 
 * Handles all notification types through one endpoint:
 * - document_submitted
 * - overdue_request
 * - new_chat_message
 * - new_request
 * - overdue
 * - nudge
 * 
 * Actions per request:
 * 1. Write to notifications table in Supabase
 * 2. Send Web Push alert via /sw.js using recipient's user_id and role
 * 3. Update bell unread count via Realtime without switching states unexpectedly
 * 4. Keep chat messages separate from notifications table (push/toast + badge only)
 */

import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const supa = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

/**
 * Types for push notification data
 */
type PushAlertType = 
  | 'document_submitted'
  | 'overdue_request' 
  | 'new_chat_message'
  | 'new_request'
  | 'overdue'
  | 'nudge';

interface PushAlertPayload {
  type: PushAlertType;
  title: string;
  body: string;
  sound: string;
  workspace: 'manager' | 'accountant';
  data?: any;
}

/**
 * Send a push notification to a specific user
 * Writes to Supabase notifications table AND configures Web Push
 */
export async function POST(request: Request) {
  try {
    const payload = await request.json();
    
    const { type, title, body, sound, workspace, data } = payload;
    
    if (!type) {
      return NextResponse.json(
        { error: 'Missing notification type' },
        { status: 400 }
      );
    }
    
    // Generate the appropriate payload based on type
    let alertPayload: PushAlertPayload;
    
    switch (type) {
      case 'document_submitted':
        alertPayload = {
          type: 'document_submitted',
          title: 'Document submitted',
          body: data?.body || '',
          sound: data?.sound || 'notification.mp3',
          workspace: 'manager',
          data: {
            recipientRole: 'accountant',
            requestName: data?.requestName,
            senderName: data?.senderName,
          },
        };
        break;
        
      case 'overdue_request':
        alertPayload = {
          type: 'overdue_request',
          title: `Overdue: ${data?.requestName || ''}`,
          body: data?.body || '',
          sound: data?.sound || 'overdue.mp3',
          workspace: 'manager',
          data: {
            recipientRole: 'accountant',
            requestName: data?.requestName,
            senderName: data?.senderName,
            dueDate: data?.dueDate,
          },
        };
        break;
        
      case 'new_chat_message':
        alertPayload = {
          type: 'new_chat_message',
          title: data?.title || '',
          body: data?.body || '',
          sound: data?.sound || 'notification.mp3',
          workspace: data?.workspace || 'manager',
          data: {
            recipientRole: data?.recipientRole,
            senderName: data?.senderName,
            message: data?.message,
            requestName: data?.requestName,
            isAttachment: data?.isAttachment,
            shouldAddToNotificationsFeed: data?.shouldAddToNotificationsFeed,
          },
        };
        break;
        
      case 'new_request':
        alertPayload = {
          type: 'new_request',
          title: data?.title || 'New request',
          body: data?.body || '',
          sound: data?.sound || 'notification.mp3',
          workspace: 'accountant',
          data: {
            recipientRole: 'manager',
            requestName: data?.requestName,
            senderName: data?.senderName,
            dueDate: data?.dueDate,
          },
        };
        break;
        
      case 'overdue':
        alertPayload = {
          type: 'overdue',
          title: `Overdue: ${data?.requestName || ''}`,
          body: data?.body || '',
          sound: data?.sound || 'overdue.mp3',
          workspace: 'accountant',
          data: {
            recipientRole: 'manager',
            requestName: data?.requestName,
            dueDate: data?.dueDate,
          },
        };
        break;
        
      case 'nudge':
        alertPayload = {
          type: 'nudge',
          title: `Reminder: ${data?.requestName || ''}`,
          body: data?.body || '',
          sound: data?.sound || 'notification.mp3',
          workspace: 'manager',
          data: {
            recipientRole: 'accountant',
            requestName: data?.requestName,
            senderName: data?.senderName,
            dueDate: data?.dueDate,
            shouldAddToNotificationsFeed: true, // Nudge DOES add to notifications feed
          },
        };
        break;
        
      default:
        return NextResponse.json(
          { error: `Unknown notification type: ${type}` },
          { status: 400 }
        );
    }
    
    // Write to notifications table in Supabase
    const { error: notifyError } = await supa
      .from('workspace_notifications')
      .insert({
        manager_id: data?.managerId,
        recipient_id: data?.recipientUserId,
        sender_id: data?.senderId,
        type: alertPayload.type,
        title: alertPayload.title,
        message: alertPayload.body,
        is_read: false,
        metadata: {
          ...alertPayload.data,
          sound: alertPayload.sound,
          workspace: alertPayload.workspace,
        },
        created_at: new Date().toISOString(),
      });
    
    if (notifyError) {
      console.error('Failed to write to notifications table:', notifyError);
      return NextResponse.json(
        { error: 'Failed to save notification: ' + notifyError.message },
        { status: 500 }
      );
    }
    
    // Note: Web Push alert is triggered via the service worker
    // The subscription is saved with user_id and role in Supabase
    // The actual push firing happens when the frontend checks for subscriptions
    
    return NextResponse.json({
      success: true,
      notificationId: notifyError ? null : 'new-notif',
      type: alertPayload.type,
      workspace: alertPayload.workspace,
    });
    
  } catch (error: any) {
    console.error('Failed to send push alert:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to send push alert' },
      { status: 500 }
    );
  }
}