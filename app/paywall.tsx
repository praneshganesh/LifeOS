import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Screen } from '@/components/ui/Screen';
import { Text } from '@/components/ui/Text';
import { usePlan } from '@/lib/PlanContext';
import { isOnboardingDone } from '@/lib/onboarding';
import { fonts, radius, spacing } from '@/constants/theme';
import { useTheme } from '@/lib/ThemeContext';
import { pickOffer, type OfferSummary } from '@/lib/billing/revenueCat';
import { PRO_TALK_DAILY } from '@/lib/planLimits';
import {
  PAYWALL_PITCH,
  billingNote,
  cadenceChipLabel,
  priceWithPeriod,
  proPlanHint,
  yearlySavingsPercent,
} from '@/lib/billing/priceCopy';
import {
  paywallLegal,
  paywallNotReadyBody,
  paywallNotReadyTitle,
  paywallProductsBody,
  paywallPurchaseAlertBody,
  paywallPurchaseAlertTitle,
  paywallRestoreBody,
} from '@/lib/billing/storeCopy';
import { promptSaveWithApple } from '@/lib/auth/appleNudge';
import { promptSaveWithGoogle } from '@/lib/auth/googleNudge';

type Cadence = 'monthly' | 'yearly';

/**
 * Hard gate when trial ends. iOS bills through Apple; Android through Google Play.
 */
export default function PaywallScreen() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const {
    entitlement,
    subscribe,
    restore,
    restartTrial,
    offers,
    billingReady,
    refreshOffers,
  } = usePlan();
  const [busy, setBusy] = useState<'pro' | 'restore' | null>(null);
  const [loadingOffers, setLoadingOffers] = useState(true);
  const [cadence, setCadence] = useState<Cadence>('monthly');

  useEffect(() => {
    let live = true;
    setLoadingOffers(true);
    void refreshOffers().finally(() => {
      if (live) setLoadingOffers(false);
    });
    return () => {
      live = false;
    };
  }, [refreshOffers]);

  const proOffer =
    pickOffer(offers, cadence === 'yearly' ? 'pro_yearly' : 'pro_monthly');
  const savingsPct = yearlySavingsPercent(
    pickOffer(offers, 'pro_monthly'),
    pickOffer(offers, 'pro_yearly')
  );

  async function afterUnlock() {
    await promptSaveWithApple({
      title: 'Save with Apple',
      message:
        'Your plan is active. Link Apple so the next phone can restore your subscription, household, and synced data. You can skip and do this later in Settings → Account.',
    });
    await promptSaveWithGoogle({
      title: 'Save with Google',
      message:
        'Your plan is active. Link Google so the next phone can restore your subscription, household, and synced data. You can skip and do this later in Settings → Account.',
    });
    const done = await isOnboardingDone();
    router.replace((done ? '/(tabs)' : '/onboarding') as Href);
  }

  async function pickPro() {
    if (busy) return;
    if (!billingReady) {
      Alert.alert(paywallPurchaseAlertTitle(), paywallPurchaseAlertBody());
      return;
    }
    if (!proOffer) {
      Alert.alert(
        'Plans unavailable',
        paywallProductsBody()
      );
      return;
    }
    setBusy('pro');
    try {
      const result = await subscribe('pro', cadence);
      if (result.ok) {
        if (result.pendingProductId) {
          const { pendingSwitchLine } = await import('@/lib/billing/revenueCat');
          const queued = pendingSwitchLine(
            {
              cadence: result.cadence,
              renewsAt: result.renewsAt,
              productId: result.productId,
            },
            result.pendingProductId
          );
          if (queued) {
            await new Promise<void>((resolve) => {
              Alert.alert('Starts at renewal', queued, [
                { text: 'OK', onPress: () => resolve() },
              ]);
            });
          }
        }
        await afterUnlock();
        return;
      }
      Alert.alert(
        result.cancelled ? 'Purchase cancelled' : 'Purchase failed',
        result.error
      );
    } catch (e) {
      Alert.alert(
        'Purchase',
        e instanceof Error ? e.message : 'Could not complete purchase.'
      );
    } finally {
      setBusy(null);
    }
  }

  async function onRestore() {
    if (busy) return;
    if (!billingReady) {
      Alert.alert(
        'Restore',
        paywallRestoreBody()
      );
      return;
    }
    setBusy('restore');
    try {
      const result = await restore();
      if (result.ok) {
        await afterUnlock();
        return;
      }
      Alert.alert('Restore', result.error || 'Nothing to restore.');
    } finally {
      setBusy(null);
    }
  }

  const title =
    entitlement.paywallReason === 'subscription_ended'
      ? 'Your subscription has ended'
      : entitlement.paywallReason === 'trial_ended'
        ? 'Your trial has ended'
        : 'Choose a plan';

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={[
          styles.wrap,
          {
            paddingTop: insets.top + spacing.xl,
            paddingBottom: insets.bottom + spacing.xxl,
          },
        ]}
        showsVerticalScrollIndicator={false}
      >
        <Text style={[styles.brand, { color: colors.ink }]}>Saavi</Text>
        <Text style={[styles.title, { color: colors.ink }]}>{title}</Text>
        <Text style={[styles.sub, { color: colors.mute }]}>
          {entitlement.paywallReason === 'subscription_ended'
            ? 'Resubscribe to keep your household, Things, and Talk. This does not start a new trial.'
            : PAYWALL_PITCH}
        </Text>

        <View style={styles.cadenceRow}>
          {(['monthly', 'yearly'] as const).map((c) => {
            const on = cadence === c;
            return (
              <Pressable
                key={c}
                onPress={() => setCadence(c)}
                style={[
                  styles.cadenceChip,
                  {
                    backgroundColor: on ? colors.ink : colors.surfaceSoft,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.cadenceText,
                    { color: on ? colors.onInk : colors.ink },
                  ]}
                >
                  {cadenceChipLabel(c, savingsPct)}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <PlanCard
          name="Pro"
          hint={proPlanHint(PRO_TALK_DAILY)}
          offer={proOffer}
          cadence={cadence}
          loading={loadingOffers && billingReady}
          billingReady={billingReady}
          selected
          busy={busy === 'pro'}
          onPress={() => void pickPro()}
          colors={colors}
        />

        {!billingReady ? (
          <View
            style={[
              styles.banner,
              { backgroundColor: colors.surfaceSoft, borderColor: colors.line },
            ]}
          >
            <Text style={[styles.bannerTitle, { color: colors.ink }]}>
              {paywallNotReadyTitle()}
            </Text>
            <Text style={[styles.bannerBody, { color: colors.mute }]}>
              {paywallNotReadyBody()}
            </Text>
          </View>
        ) : null}

        <Pressable onPress={() => void onRestore()} hitSlop={8} style={styles.restore}>
          <Text style={{ color: colors.mute, fontFamily: fonts.sansMedium, fontSize: 16 }}>
            {busy === 'restore' ? 'Restoring…' : 'Restore purchases'}
          </Text>
        </Pressable>

        <Text style={[styles.legal, { color: colors.mute }]}>
          {paywallLegal()}{' '}
          <Text
            style={[styles.legalLink, { color: colors.ink }]}
            onPress={() => router.push('/settings/terms' as Href)}
          >
            Terms
          </Text>
          {' · '}
          <Text
            style={[styles.legalLink, { color: colors.ink }]}
            onPress={() => router.push('/settings/privacy-policy' as Href)}
          >
            Privacy Policy
          </Text>
        </Text>

        {__DEV__ ? (
          <Pressable
            onPress={() =>
              void restartTrial().then(() => router.replace('/(tabs)' as Href))
            }
            hitSlop={8}
            style={styles.dev}
          >
            <Text style={{ color: colors.faint, fontSize: 14 }}>
              Dev: restart trial
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </Screen>
  );
}

function PlanCard({
  name,
  hint,
  offer,
  cadence,
  loading,
  billingReady,
  selected,
  busy,
  onPress,
  colors,
}: {
  name: string;
  hint: string;
  offer?: OfferSummary;
  cadence: 'monthly' | 'yearly';
  loading: boolean;
  billingReady: boolean;
  selected: boolean;
  busy: boolean;
  onPress: () => void;
  colors: { ink: string; mute: string; accent: string; surface: string; line: string; onInk: string };
}) {
  // Apple requires the billing period next to the price.
  const price = loading ? '…' : priceWithPeriod(offer, cadence) || 'Unavailable';
  const note = loading ? '' : billingNote(offer, cadence);

  return (
    <Pressable
      onPress={onPress}
      disabled={busy}
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: selected ? colors.ink : colors.surface,
          opacity: pressed || busy ? 0.92 : 1,
        },
      ]}
    >
      <View style={styles.cardTop}>
        <Text
          style={[
            styles.cardName,
            { color: selected ? colors.onInk : colors.ink },
          ]}
        >
          {name}
        </Text>
        <Text
          style={[
            styles.cardPrice,
            { color: selected ? colors.onInk : colors.ink },
          ]}
        >
          {price}
        </Text>
      </View>
      <Text
        style={[
          styles.cardHint,
          { color: selected ? colors.onInk : colors.mute, opacity: selected ? 0.8 : 1 },
        ]}
      >
        {hint}
      </Text>
      {note ? (
        <Text
          style={[
            styles.cardHint,
            { color: selected ? colors.onInk : colors.mute, opacity: selected ? 0.8 : 1, marginTop: 4 },
          ]}
        >
          {note}
        </Text>
      ) : null}
      {busy ? (
        <ActivityIndicator
          style={{ marginTop: 14 }}
          color={selected ? colors.onInk : colors.accent}
        />
      ) : (
        <Text
          style={[
            styles.cardCta,
            { color: selected ? colors.onInk : colors.accent },
          ]}
        >
          Continue
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingHorizontal: spacing.lg,
    flexGrow: 1,
  },
  brand: {
    fontFamily: fonts.sansSemi,
    fontSize: 18,
    letterSpacing: -0.3,
    marginBottom: spacing.md,
  },
  title: {
    fontFamily: fonts.sansSemi,
    fontSize: 32,
    letterSpacing: -0.6,
    lineHeight: 38,
  },
  sub: {
    fontFamily: fonts.sans,
    fontSize: 17,
    lineHeight: 24,
    marginTop: 10,
    marginBottom: spacing.lg,
  },
  cadenceRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: spacing.lg,
  },
  cadenceChip: {
    flex: 1,
    height: 44,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cadenceText: {
    fontFamily: fonts.sansSemi,
    fontSize: 15,
  },
  card: {
    borderRadius: radius.xl,
    padding: spacing.lg,
    marginBottom: spacing.md,
  },
  cardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    gap: spacing.md,
  },
  cardName: {
    fontFamily: fonts.sansSemi,
    fontSize: 22,
    letterSpacing: -0.3,
  },
  cardPrice: {
    fontFamily: fonts.sansSemi,
    fontSize: 18,
    letterSpacing: -0.2,
  },
  cardHint: {
    fontFamily: fonts.sans,
    fontSize: 15,
    lineHeight: 21,
    marginTop: 8,
  },
  cardCta: {
    fontFamily: fonts.sansSemi,
    fontSize: 16,
    marginTop: 16,
  },
  banner: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    marginTop: spacing.sm,
    marginBottom: spacing.sm,
  },
  bannerTitle: {
    fontFamily: fonts.sansSemi,
    fontSize: 16,
    marginBottom: 4,
  },
  bannerBody: {
    fontFamily: fonts.sans,
    fontSize: 15,
    lineHeight: 21,
  },
  restore: {
    alignSelf: 'center',
    marginTop: spacing.lg,
    padding: 8,
  },
  legal: {
    fontFamily: fonts.sans,
    fontSize: 14,
    lineHeight: 20,
    marginTop: spacing.md,
    textAlign: 'center',
  },
  legalLink: {
    fontFamily: fonts.sansMedium,
    fontSize: 14,
    lineHeight: 20,
    textDecorationLine: 'underline',
  },
  dev: {
    marginTop: spacing.xl,
    alignSelf: 'center',
  },
});
