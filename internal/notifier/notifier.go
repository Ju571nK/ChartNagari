// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Youngsoo Kwon (Ju571nK) - https://github.com/Ju571nK/ChartNagari

package notifier

import (
	"context"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/rs/zerolog"

	"github.com/Ju571nK/Chatter/internal/alertdrop"
	appconfig "github.com/Ju571nK/Chatter/internal/config"
	"github.com/Ju571nK/Chatter/pkg/models"
)

// Sender is the interface that any notification backend must implement.
type Sender interface {
	// Send dispatches a single signal. Returns an error on transport/API failure.
	Send(ctx context.Context, sig models.Signal) error
	// Name returns a human-readable backend identifier used in log messages.
	Name() string
}

// AlertSender is an optional extension to Sender for backends that can return
// a platform message_id after dispatch (e.g. TelegramSender.SendAlert).
// Notifier uses this to capture the id for later editMessageReplyMarkup calls.
type AlertSender interface {
	Sender
	SendAlert(ctx context.Context, sig models.Signal) (int64, error)
}

// MarkStoreSet is the subset of SignalMarkStore the Notifier uses.
// *storage.SignalMarkStore satisfies it. Defined here as a small interface
// to avoid a hard dependency on the storage package from notifier internals.
type MarkStoreSet interface {
	SetMessageID(signalID int64, msgID int64) error
}

// TextSender is an optional extension to Sender for sending raw text messages.
// Backends that implement this receive Announce() calls (e.g. startup notices).
type TextSender interface {
	SendText(ctx context.Context, text string) error
}

// MacroEvent is the minimal view of an economic event the Notifier needs to
// annotate alerts. Defined locally to avoid a hard dependency on the storage
// package (mirrors the MarkStoreSet pattern above).
type MacroEvent struct {
	EventTime time.Time
	Country   string
	Event     string
}

// MacroEventLookup returns imminent high-impact macro events within window,
// soonest first. Read-only and non-consuming. *storage.DB is adapted to this
// in main. When wired, the Notifier annotates alerts dispatched while a
// high-impact event falls inside the window.
type MacroEventLookup interface {
	ImminentHighImpact(window time.Duration) ([]MacroEvent, error)
}

// Config holds Notifier tuning parameters.
type Config struct {
	// ScoreThreshold is the minimum signal score required to trigger a notification.
	// Signals below this value are silently dropped.
	// PRD reference: weak≥5, medium≥8, strong≥12.
	ScoreThreshold float64

	// CooldownDur is the minimum time between notifications for the same
	// symbol+rule combination. Default per PRD is 4 hours.
	CooldownDur time.Duration
}

// DefaultConfig returns sane production defaults.
func DefaultConfig() Config {
	return Config{
		ScoreThreshold: 5.0,
		CooldownDur:    4 * time.Hour,
	}
}

// Notifier filters scored signals and dispatches them to all registered senders.
// It is safe for concurrent use.
type Notifier struct {
	cfg           Config
	cooldown      *Cooldown
	dailyLimit    *DailyLimit
	senders       []Sender
	log           zerolog.Logger
	alertHolder   *appconfig.AlertConfigHolder
	profileHolder *appconfig.SymbolProfilesHolder // optional; set via WithProfileHolder
	overrideStore appconfig.OverrideGetter        // optional; set via WithOverrideStore
	markStore     MarkStoreSet                    // optional; nil disables message_id capture
	macroStore    MacroEventLookup                // optional; nil disables macro annotations
	macroWindow   time.Duration                   // stock/crypto event proximity
	fxMacroWindow time.Duration                   // forex event proximity
	drops         alertdrop.Store                 // set via WithDropStore; Nop when unset
}

// New creates a Notifier from the given config and logger.
func New(cfg Config, log zerolog.Logger) *Notifier {
	return &Notifier{
		cfg:           cfg,
		cooldown:      NewCooldown(cfg.CooldownDur),
		dailyLimit:    NewDailyLimit(),
		log:           log,
		fxMacroWindow: time.Hour,
		drops:         alertdrop.Nop{},
	}
}

// Register adds a sender backend. Call before the first Notify.
func (n *Notifier) Register(s Sender) {
	n.senders = append(n.senders, s)
}

// SetAlertConfigHolder wires an optional live-updated alert configuration holder.
func (n *Notifier) SetAlertConfigHolder(h *appconfig.AlertConfigHolder) {
	n.alertHolder = h
}

// WithProfileHolder wires an optional symbol profiles holder for per-symbol
// cooldown and daily limit resolution. Returns n for chaining.
func (n *Notifier) WithProfileHolder(h *appconfig.SymbolProfilesHolder) *Notifier {
	n.profileHolder = h
	return n
}

// WithOverrideStore wires an optional per-symbol override store used together
// with profileHolder by EffectiveAlertConfig. Returns n for chaining.
func (n *Notifier) WithOverrideStore(s appconfig.OverrideGetter) *Notifier {
	n.overrideStore = s
	return n
}

// WithMarkStore wires an optional mark store used to persist the Telegram
// message_id after SendAlert. When nil, message_id capture is disabled.
// Returns n for chaining.
func (n *Notifier) WithMarkStore(s MarkStoreSet) *Notifier {
	n.markStore = s
	return n
}

// WithDropStore wires drop recording. A nil store installs Nop.
// Returns n for chaining.
func (n *Notifier) WithDropStore(s alertdrop.Store) *Notifier {
	if s == nil {
		s = alertdrop.Nop{}
	}
	n.drops = s
	return n
}

// WithMacroStore wires an optional macro-event lookup. When a high-impact
// economic event falls within window of dispatch time, outgoing alerts gain a
// ⚠️ warning line. Fail-open: a nil store, window <= 0, or any lookup error
// simply omits the annotation and never blocks the alert. Returns n for chaining.
func (n *Notifier) WithMacroStore(store MacroEventLookup, window time.Duration) *Notifier {
	n.macroStore = store
	n.macroWindow = window
	return n
}

// WithForexMacroWindow sets the FX proximity window. The default is one hour;
// WithMacroStore's window continues to apply to stocks and crypto.
func (n *Notifier) WithForexMacroWindow(window time.Duration) *Notifier {
	n.fxMacroWindow = window
	return n
}

// macroAnnotation returns a warning line when a high-impact macro event is
// imminent, or "" otherwise. Fail-open: a nil store or any lookup error yields "".
func (n *Notifier) macroAnnotation(sig models.Signal) string {
	if n.macroStore == nil || n.macroWindow <= 0 {
		return ""
	}
	window := n.macroWindow
	if sig.AssetClass == models.AssetForex {
		window = n.fxMacroWindow
	}
	if window <= 0 {
		return ""
	}
	queryWindow := n.macroWindow
	if n.fxMacroWindow > queryWindow {
		queryWindow = n.fxMacroWindow
	}
	events, err := n.macroStore.ImminentHighImpact(queryWindow)
	if err != nil {
		n.log.Warn().Err(err).Msg("macro annotation lookup failed — sending alert without it")
		return ""
	}
	var best *MacroEvent
	bestDistance := window + time.Second
	for i := range events {
		e := &events[i]
		if !eventRelevant(sig, e.Country) {
			continue
		}
		distance := time.Until(e.EventTime)
		if distance < 0 {
			distance = -distance
		}
		if distance > window || distance >= bestDistance {
			continue
		}
		best, bestDistance = e, distance
	}
	if best == nil {
		return ""
	}
	mins := int(math.Round(time.Until(best.EventTime).Minutes()))
	if sig.AssetClass == models.AssetForex {
		currency := eventCurrency(sig.Symbol, best.Country)
		if mins >= 0 {
			return fmt.Sprintf("⚠️ %s %s in %dm", currency, best.Event, mins)
		}
		return fmt.Sprintf("⚠️ %s %s %dm ago", currency, best.Event, -mins)
	}
	if mins >= 0 {
		return fmt.Sprintf("⚠️ High-impact macro event in %dm: %s (%s)", mins, best.Event, best.Country)
	}
	return fmt.Sprintf("⚠️ High-impact macro event %dm ago: %s (%s)", -mins, best.Event, best.Country)
}

var eventCountries = map[string][]string{
	"USD": {"US"}, "EUR": {"EU", "DE", "FR", "IT"},
	"GBP": {"GB"}, "JPY": {"JP"}, "CHF": {"CH"},
	"CAD": {"CA"}, "AUD": {"AU"}, "NZD": {"NZ"}, "CNY": {"CN"},
}

func eventCurrency(symbol, country string) string {
	if len(symbol) != 6 {
		return ""
	}
	country = strings.ToUpper(country)
	for _, currency := range []string{symbol[:3], symbol[3:]} {
		for _, c := range eventCountries[currency] {
			if c == country {
				return currency
			}
		}
	}
	return ""
}

func eventRelevant(sig models.Signal, country string) bool {
	if sig.AssetClass != models.AssetForex {
		return strings.EqualFold(country, "US")
	}
	return eventCurrency(sig.Symbol, country) != ""
}

// Announce sends a raw HTML text message to all senders that implement TextSender.
// Bypasses score threshold and cooldown — intended for system-level notices only.
func (n *Notifier) Announce(ctx context.Context, text string) {
	for _, s := range n.senders {
		if ts, ok := s.(TextSender); ok {
			if err := ts.SendText(ctx, text); err != nil {
				n.log.Error().Err(err).Str("sender", s.Name()).Msg("failed to send system announcement")
			}
		}
	}
}

// Notify processes a batch of signals:
//  1. Drops signals whose Score is below ScoreThreshold.
//  2. Skips signals still within the cooldown window.
//  3. Dispatches accepted signals to every registered sender in order.
//     Errors from individual senders are logged but do not abort remaining senders.
func (n *Notifier) Notify(ctx context.Context, signals []models.Signal) {
	threshold := n.cfg.ScoreThreshold
	if n.alertHolder != nil {
		threshold = n.alertHolder.Get().ScoreThreshold
	}

	for _, sig := range signals {
		if sig.Score < threshold {
			n.log.Debug().
				Str("symbol", sig.Symbol).
				Str("rule", sig.Rule).
				Float64("score", sig.Score).
				Float64("threshold", threshold).
				Msg("signal score below threshold — skipping")
			n.drops.Record(alertdrop.Of(alertdrop.ScoreFloor, sig).WithThreshold(threshold))
			continue
		}

		// Per-symbol effective config (falls through to global when no override / no holder).
		var cooldownDur time.Duration
		var dailyLimit int
		if n.profileHolder != nil {
			eff := appconfig.EffectiveAlertConfig(sig.Symbol, n.profileHolder, n.overrideStore)
			if eff.CooldownHours > 0 {
				cooldownDur = time.Duration(eff.CooldownHours) * time.Hour
			}
			dailyLimit = eff.AlertLimitPerDay
		}

		if !n.cooldown.AllowWithDuration(sig.Symbol, sig.Rule, cooldownDur) {
			n.log.Debug().
				Str("symbol", sig.Symbol).
				Str("rule", sig.Rule).
				Msg("notification cooldown active — skipping")
			applied := cooldownDur
			if applied <= 0 {
				applied = n.cfg.CooldownDur
			}
			n.drops.Record(alertdrop.Of(alertdrop.Cooldown, sig).WithDetail(applied.String()))
			continue
		}

		if !n.dailyLimit.Allow(sig.Symbol, dailyLimit) {
			n.log.Debug().
				Str("symbol", sig.Symbol).
				Int("limit", dailyLimit).
				Msg("daily alert limit reached — skipping")
			n.drops.Record(alertdrop.Of(alertdrop.DailyLimit, sig).WithThreshold(float64(dailyLimit)))
			continue
		}

		// Annotate with an imminent high-impact macro event, if any (fail-open).
		// sig is a loop-local copy, so this mutation never escapes the dispatch.
		if note := n.macroAnnotation(sig); note != "" {
			sig.MacroNote = note
		}

		n.log.Info().
			Str("symbol", sig.Symbol).
			Str("rule", sig.Rule).
			Str("direction", sig.Direction).
			Float64("score", sig.Score).
			Msg("dispatching signal")

		for _, sender := range n.senders {
			if err := n.send(ctx, sender, sig); err != nil {
				n.log.Error().
					Err(err).
					Str("sender", sender.Name()).
					Str("symbol", sig.Symbol).
					Msg("failed to send notification")
				n.drops.Record(alertdrop.Of(alertdrop.DeliveryFail, sig).
					WithSender(sender.Name()).
					WithDetail(alertdrop.DeliveryFailDetail))
			}
		}
	}
}

// send dispatches one signal and, for AlertSender, stores the platform message id.
// A message-id write failure is logged and is not a delivery failure.
func (n *Notifier) send(ctx context.Context, sender Sender, sig models.Signal) error {
	as, ok := sender.(AlertSender)
	if !ok {
		return sender.Send(ctx, sig)
	}
	msgID, err := as.SendAlert(ctx, sig)
	if err != nil {
		return err
	}
	if n.markStore != nil && msgID != 0 {
		if err := n.markStore.SetMessageID(sig.ID, msgID); err != nil {
			n.log.Warn().Err(err).Int64("signal_id", sig.ID).Msg("set message_id failed")
		}
	}
	return nil
}
