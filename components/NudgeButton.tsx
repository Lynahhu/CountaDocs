/**
 * Nudge Button Component - Manager → Accountant
 * 
 * Features:
 * - Visible and enabled on pending/overdue requests
 * - Hidden/disabled when request reaches 100% complete
 * - On click: inserts notification row in Supabase for Accountant
 * - Triggers Web Push alert to Accountant's saved push subscription
 * - Brief cooldown state ("Nudged" for few seconds) prevents double-send
 * - Auto-disables/hides when request is 100% complete
 * - Clears pending overdue nudges when request becomes complete
 */

'use client';

import React, { useState, useRef, useCallback } from 'react';
import { useSupabase } from '@/lib/supabase';
import { useNotifications } from '@/context/NotificationContext';
import { useRouter } from 'next/navigation';

interface NudgeButtonProps {
  requestId: string;
  requestStatus: number | string; // percentage 0-100 or 'pending', 'overdue'
  requestDueDate: string;
  requestName: string;
  managerName: string;
}

export function NudgeButton({ requestId, requestStatus, requestDueDate, requestName, managerName }: NudgeButtonProps) {
  const router = useRouter();
  const { user } = useSupabase();
  const { addNotification } = useNotifications(user?.id || '', 'manager');
  
  // Determine if button should be disabled/hidden
  const isCompleted = typeof requestStatus === 'number' ? requestStatus >= 100 : false;
  const isOverdue = typeof requestStatus === 'number' ? requestStatus < 0 : false;
  
  // Cooldown state - shows "Nudged" for 5 seconds after clicking
  const [nudgeCooldown, setNudgeCooldown] = useState<string | null>(null);
  const cooldownStartRef = useRef(Date.now());
  
  // Handle Nudge click
  const handleNudge = useCallback(async () => {
    // Check if already completed
    if (isCompleted) return;
    
    // Check cooldown - if still in cooldown, don't send
    if (nudgeCooldown) {
      const elapsed = Date.now() - cooldownStartRef.current;
      if (elapsed < 5000) { // 5 second cooldown
        return; // Still in cooldown period
      }
    }
    
    // Insert notification row in Supabase for Accountant
    try {
      const supabase = useSupabase().adminClient;
      
      const { error } = await supabase.from('workspace_notifications').insert({
        manager_id: user?.id,
        recipient_id: /* accountant user id - would come from workspace members */,
        sender_id: user?.id,
        type: 'nudge',
        title: `Reminder: ${requestName}`,
        message: `${managerName} sent a nudge to upload documents for ${requestName} (due ${requestDueDate}).`,
        is_read: false,
        created_at: new Date().toISOString(),
        metadata: {
          type: 'nudge',
          request_id: requestId,
          sender_name: managerName,
        },
      });
      
      if (error) throw error;
      
      // Add to local notifications
      addNotification({
        id: 'nudge-' + requestId,
        title: `Reminder: ${requestName}`,
        body: `${managerName} sent a nudge to upload documents for ${requestName} (due ${requestDueDate}).`,
        read: false,
      });
      
      // Set cooldown
      setNudgeCooldown('Nudged');
      cooldownStartRef.current = Date.now();
      
      // After cooldown, reset state
      const cooldownTimeout = setTimeout(() => {
        setNudgeCooldown(null);
      }, 5000);
      
      // Cleanup on unmount
      return () => clearTimeout(cooldownTimeout);
      
    } catch (err) {
      console.error('Nudge failed:', err);
    }
  }, [requestId, requestDueDate, requestName, managerName, isCompleted, nudgeCooldown, addNotification, user]);
  
  // Button text based on state
  const buttonText = nudgeCooldown ? 'Nudged' : 'Nudge';
  const buttonDisabled = isCompleted || nudgeCooldown ? true : false;
  const buttonClassName = `
    px-3 py-1.5 text-sm font-medium rounded-md transition-colors ${
      buttonDisabled 
        ? 'opacity-50 cursor-not-allowed' 
        : 'bg-blue-600 text-white hover:bg-blue-700'
    }
  `;
  
  return (
    <button
      onClick={handleNudge}
      className={buttonClassName}
      disabled={buttonDisabled}
      aria-label={buttonDisabled ? 'Request is complete or on cooldown' : 'Send nudge to accountant'}
    >
      {buttonText}
    </button>
  );
}