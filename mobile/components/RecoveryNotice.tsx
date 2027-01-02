/* Why the camera is back, and why it now wants a photo. Sits over the
 * photo-only camera after a barcode dead end (404 not_found, or a 200 marked
 * result_reason: missing_context).
 *
 * It replaced a full-screen stop with a "Scan ingredient label" button: over
 * the 30 days to 2027-01-01 a third of those screens never led to a photo.
 *
 * Missing information is not a verdict: neutral surface and ink, no verdict
 * color, band or confidence meter. */
import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { Icon, IconName } from './Icon';
import { theme } from '../constants/theme';
import { sans } from '../constants/fonts';
import type { RecoveryReason } from '../services/recovery';

export const RECOVERY_NOTICE_COPY: Record<RecoveryReason, { icon: IconName; title: string; body: string }> = {
  not_found: {
    icon: 'barcode',
    title: 'Product not found',
    body: 'This barcode isn’t in our databases.',
  },
  missing_context: {
    icon: 'alert',
    title: 'No ingredients on file',
    body: 'We can’t tell if it’s gluten-free from the barcode.',
  },
};

interface RecoveryNoticeProps {
  reason: RecoveryReason;
  /** missing_context only: what the database called the product. Display only. */
  productName?: string | null;
}

// The card shares a fixed-height column with the shutter and can't scroll, so
// all of the column's text (this card, and the exit pill and instructions in
// app/index.tsx) stops growing before it could push the controls off a small
// phone.
export const RECOVERY_MAX_FONT_SCALE = 1.4;

export function RecoveryNotice({ reason, productName }: RecoveryNoticeProps) {
  const copy = RECOVERY_NOTICE_COPY[reason];
  return (
    <View style={styles.card}>
      <Icon name={copy.icon} size={22} color={theme.color.ink} stroke={2} />
      <View style={styles.copy}>
        <Text style={styles.title} accessibilityRole="header" maxFontSizeMultiplier={RECOVERY_MAX_FONT_SCALE}>
          {copy.title}
        </Text>
        {productName ? (
          <Text style={styles.name} numberOfLines={1} maxFontSizeMultiplier={RECOVERY_MAX_FONT_SCALE}>
            {productName}
          </Text>
        ) : null}
        <Text style={styles.body} maxFontSizeMultiplier={RECOVERY_MAX_FONT_SCALE}>{copy.body}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.space[3],
    marginTop: theme.space[3],
    padding: theme.space[4],
    borderRadius: theme.radius.lg,
    backgroundColor: theme.color.surface,
  },
  copy: {
    flex: 1,
  },
  title: {
    fontFamily: sans('700'),
    fontSize: 16,
    lineHeight: 21,
    color: theme.color.ink,
  },
  name: {
    fontFamily: sans('600'),
    fontSize: 14,
    lineHeight: 19,
    color: theme.color.ink,
    marginTop: 1,
  },
  body: {
    fontFamily: sans('400'),
    fontSize: 13.5,
    lineHeight: 18.5,
    color: theme.color.sub,
    marginTop: 2,
  },
});
