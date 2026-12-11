// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Youngsoo Kwon (Ju571nK) - https://github.com/Ju571nK/ChartNagari

// Package pipeline connects the data storage, indicator engine, rule engine,
// AI interpreter, and notifier into a single periodic analysis loop.
//
// Flow (per symbol, per tick):
//
//	SQLite OHLCV → indicator.Compute → engine.Run → interpreter.Enrich → notifier.Notify
package pipeline

import (
	"context"
	"fmt"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"

	"github.com/Ju571nK/Chatter/internal/alertdrop"
	appconfig "github.com/Ju571nK/Chatter/internal/config"
	"github.com/Ju571nK/Chatter/internal/engine"
	"github.com/Ju571nK/Chatter/internal/indicator"
	"github.com/Ju571nK/Chatter/internal/interpreter"
	"github.com/Ju571nK/Chatter/internal/market"
	"github.com/Ju571nK/Chatter/internal/notifier"
	"github.com/Ju571nK/Chatter/internal/sequence"
	"github.com/Ju571nK/Chatter/internal/wyckoff"
	"github.com/Ju571nK/Chatter/pkg/models"
)

// OHLCVReader is the storage interface the pipeline depends on.
// *storage.DB satisfies this interface.
type OHLCVReader interface {
	GetOHLCV(symbol, timeframe string, limit int) ([]models.OHLCV, error)
}

// SignalSaver persists generated signals for later retrieval (e.g., chart markers).
// *storage.DB satisfies this interface.
type SignalSaver interface {
	SaveSignal(sig models.Signal) (int64, error)
}

// PaperTrader tracks virtual paper positions driven by live signals.
// *paper.Trader satisfies this interface.
type PaperTrader interface {
	OnSignals(signals []models.Signal)
	CheckPositions(sym string, allBars map[string][]models.OHLCV)
}

// PriceAlertWatcher checks user-defined price targets on every pipeline tick.
// *pricealert.Watcher satisfies this interface.
type PriceAlertWatcher interface {
	CheckSymbol(ctx context.Context, symbol string, currentPrice float64)
}

// ExecutionDispatcher fans out TradeSignal envelopes to registered plugins.
// *execution.Dispatcher satisfies this interface. Kept as an interface so the
// pipeline has no hard dependency on the execution package (tests can stub).
type ExecutionDispatcher interface {
	Dispatch(ctx context.Context, signal models.TradeSignal)
}

// SignalBroadcaster pushes new signals to connected WebSocket clients.
// *hub.Hub satisfies this interface.
type SignalBroadcaster interface {
	Broadcast(msgType string, payload interface{})
}

// ForwardReturnStore persists forward return updates.
// *storage.DB satisfies this interface.
type ForwardReturnStore interface {
	ForwardReturnDB
	ForwardReturnOHLCVReader
}

// Config controls pipeline timing and data parameters.
type Config struct {
	Interval        time.Duration // how often to run analysis (default: 1 minute)
	Lookback        int           // bars to load per TF (default: 200)
	SignalMinScore  float64       // minimum score to persist a signal to DB (default: 5.0)
	SignalCooldown  time.Duration // minimum gap between saves for same symbol+rule (default: 4h)
	MTFConsensusMin int           // ≥2 enables direction consensus filter. 1=disabled (legacy). Default 2
}

// DefaultConfig returns sensible production defaults.
func DefaultConfig() Config {
	return Config{
		Interval:        time.Minute,
		Lookback:        200,
		SignalMinScore:  5.0,
		SignalCooldown:  4 * time.Hour,
		MTFConsensusMin: 2,
	}
}

// Pipeline periodically reads OHLCV data, computes indicators, runs rules,
// applies AI interpretation for high-scoring signals, and dispatches notifications.
// It is safe to call Run once per instance.
type Pipeline struct {
	cfg              Config
	db               OHLCVReader
	opportunitySaver HTFOpportunitySaver
	sigSaver         SignalSaver                  // optional; set via SetSignalSaver
	paperTrader      PaperTrader                  // optional; set via SetPaperTrader
	alertHolder      *appconfig.AlertConfigHolder // optional; set via SetAlertConfigHolder
	eng              *engine.RuleEngine
	interp           *interpreter.Interpreter
	notif            *notifier.Notifier
	symbols          []string
	timeframes       []string
	log              zerolog.Logger
	assetClasses     map[string]models.AssetClass
	forexVolume      models.VolumeQuality
	forexProxy       bool
	forexReady       func() bool
	forexSymbolReady func(string) bool
	forexSources     map[string]models.Signal
	marketOpen       bool // tracks NYSE open/close state for transition logging

	priceAlertWatcher PriceAlertWatcher   // optional; set via SetPriceAlertWatcher
	broadcaster       SignalBroadcaster   // optional; set via SetBroadcaster
	dispatcher        ExecutionDispatcher // optional; set via SetExecutionDispatcher

	seqTracker *sequence.Tracker // tracks signal sequences for bonus scoring

	profileHolder *appconfig.SymbolProfilesHolder // optional; set via SetSymbolProfiles
	tuningHolder  *appconfig.SignalTuningHolder   // optional; set via SetSignalTuningHolder
	overrideStore appconfig.OverrideGetter        // optional; set via SetOverrideStore. nil → profile-only resolution

	forwardReturnDB    ForwardReturnDB          // optional; set via SetForwardReturnStore
	forwardReturnOHLCV ForwardReturnOHLCVReader // optional; set via SetForwardReturnStore
	drops              alertdrop.Store          // optional; set via WithDropStore. nil behaves as Nop

	sigCooldownMu sync.Mutex
	sigLastSaved  map[string]time.Time // key: symbol+":"+rule
}

// New creates a Pipeline wired to the provided components.
func New(
	cfg Config,
	db OHLCVReader,
	eng *engine.RuleEngine,
	interp *interpreter.Interpreter,
	notif *notifier.Notifier,
	symbols []string,
	timeframes []string,
	log zerolog.Logger,
) *Pipeline {
	return &Pipeline{
		cfg:          cfg,
		db:           db,
		eng:          eng,
		interp:       interp,
		notif:        notif,
		symbols:      symbols,
		timeframes:   timeframes,
		log:          log,
		seqTracker:   sequence.New(),
		sigLastSaved: make(map[string]time.Time),
		drops:        alertdrop.Nop{},
	}
}

// WithDropStore wires drop recording. A nil store installs Nop.
// Returns p for chaining.
func (p *Pipeline) WithDropStore(s alertdrop.Store) *Pipeline {
	if s == nil {
		s = alertdrop.Nop{}
	}
	p.drops = s
	return p
}

// SetSignalSaver wires an optional signal persistence store.
// Call before Run; safe to call only once.
func (p *Pipeline) SetSignalSaver(ss SignalSaver) {
	p.sigSaver = ss
}

// SetPaperTrader wires an optional paper trading simulator.
func (p *Pipeline) SetPaperTrader(pt PaperTrader) {
	p.paperTrader = pt
}

// SetPriceAlertWatcher wires an optional price alert checker.
func (p *Pipeline) SetPriceAlertWatcher(w PriceAlertWatcher) {
	p.priceAlertWatcher = w
}

// SetBroadcaster wires an optional WebSocket broadcaster.
func (p *Pipeline) SetBroadcaster(b SignalBroadcaster) {
	p.broadcaster = b
}

// SetExecutionDispatcher wires the Phase 2 trade execution dispatcher. When set,
// every enriched signal that passes notifier filtering is also converted to a
// TradeSignal envelope and fanned out to eligible plugins.
func (p *Pipeline) SetExecutionDispatcher(d ExecutionDispatcher) {
	p.dispatcher = d
}

// SetAlertConfigHolder wires an optional live-updated alert configuration holder.
func (p *Pipeline) SetAlertConfigHolder(h *appconfig.AlertConfigHolder) {
	p.alertHolder = h
}

// SetSymbolProfiles wires an optional per-symbol profile holder for rule filtering.
func (p *Pipeline) SetSymbolProfiles(h *appconfig.SymbolProfilesHolder) {
	p.profileHolder = h
}

// SetOverrideStore wires an optional per-symbol override store for hot-reload alert config.
// When set, EffectiveAlertConfig merges profile defaults with per-symbol DB rows on each tick.
func (p *Pipeline) SetOverrideStore(store appconfig.OverrideGetter) {
	p.overrideStore = store
}

// SetSignalTuningHolder wires an optional live-updated signal tuning configuration holder.
func (p *Pipeline) SetSignalTuningHolder(h *appconfig.SignalTuningHolder) {
	p.tuningHolder = h
}

// SetForwardReturnStore wires the forward return tracking store.
func (p *Pipeline) SetForwardReturnStore(frDB ForwardReturnDB, ohlcv ForwardReturnOHLCVReader) {
	p.forwardReturnDB = frDB
	p.forwardReturnOHLCV = ohlcv
}

// SetCryptoSymbols records which symbols are crypto (vs stock) for TP/SL multiplier selection.
func (p *Pipeline) SetCryptoSymbols(syms []string) {
	if p.assetClasses == nil {
		p.assetClasses = make(map[string]models.AssetClass)
	}
	for _, s := range syms {
		p.assetClasses[s] = models.AssetCrypto
	}
}

func (p *Pipeline) SetForexSymbols(syms []string, quality models.VolumeQuality, proxy bool) {
	if p.assetClasses == nil {
		p.assetClasses = make(map[string]models.AssetClass)
	}
	for _, s := range syms {
		p.assetClasses[s] = models.AssetForex
	}
	p.forexVolume = quality
	p.forexProxy = proxy
}

func (p *Pipeline) SetForexReady(ready func() bool) { p.forexReady = ready }

func (p *Pipeline) SetForexSymbolReady(ready func(string) bool) { p.forexSymbolReady = ready }

func (p *Pipeline) SetForexSources(sources map[string]models.Signal) { p.forexSources = sources }

func (p *Pipeline) SetIndexSymbols(syms []string) {
	if p.assetClasses == nil {
		p.assetClasses = make(map[string]models.AssetClass)
	}
	for _, s := range syms {
		p.assetClasses[s] = models.AssetIndex
	}
}

func (p *Pipeline) assetClass(sym string) models.AssetClass {
	if class := p.assetClasses[sym]; class != "" {
		return class
	}
	return models.AssetStock
}

// Run starts the periodic analysis loop. It blocks until ctx is cancelled.
func (p *Pipeline) Run(ctx context.Context) {
	ticker := time.NewTicker(p.cfg.Interval)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			p.runOnce(ctx)
		case <-ctx.Done():
			return
		}
	}
}

// RunOnce executes one analysis cycle across all configured symbols.
// It is exported for testing purposes.
func (p *Pipeline) RunOnce(ctx context.Context) {
	p.runOnce(ctx)
}

func (p *Pipeline) runOnce(ctx context.Context) {
	isOpen := market.IsUSMarketOpen(time.Now())
	if isOpen != p.marketOpen {
		if isOpen {
			p.log.Info().Msg("US market opened — stock analysis started")
		} else {
			p.log.Info().Msg("US market closed — stock analysis paused")
		}
		p.marketOpen = isOpen
	}

	for _, sym := range p.symbols {
		if ctx.Err() != nil {
			return
		}
		if !market.IsOpen(p.assetClass(sym), time.Now()) {
			continue
		}
		if p.assetClass(sym) == models.AssetForex && !p.forexAnalysisReady(sym) {
			continue
		}
		p.analyzeSymbol(ctx, sym)
	}

	if store, ok := p.opportunitySaver.(interface {
		UpdateHTFOutcomes(context.Context, time.Time) error
	}); ok {
		outcomeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		if err := store.UpdateHTFOutcomes(outcomeCtx, time.Now().UTC()); err != nil {
			p.log.Warn().Err(err).Msg("HTF outcome update failed")
		}
		cancel()
	}

	// Forward return tracking: update historical signals with actual returns.
	if p.forwardReturnDB != nil && p.forwardReturnOHLCV != nil {
		updateForwardReturns(ctx, p.forwardReturnDB, p.forwardReturnOHLCV, p.forexSources, p.forexForwardReturnReady, p.log)
	}
}

func (p *Pipeline) forexAnalysisReady(symbol string) bool {
	if p.forexSymbolReady != nil {
		return p.forexSymbolReady(symbol)
	}
	if p.forexReady != nil {
		return p.forexReady()
	}
	return true
}

func (p *Pipeline) forexForwardReturnReady(symbol string) bool {
	return (p.forexSymbolReady != nil || p.forexReady != nil) && p.forexAnalysisReady(symbol)
}

func (p *Pipeline) analyzeSymbol(ctx context.Context, sym string) {
	// Load OHLCV bars for each configured timeframe.
	allBars := make(map[string][]models.OHLCV, len(p.timeframes))
	for _, tf := range p.timeframes {
		bars, err := p.db.GetOHLCV(sym, tf, p.cfg.Lookback)
		if err != nil {
			p.log.Error().Err(err).Str("symbol", sym).Str("tf", tf).Msg("OHLCV load failed")
			continue
		}
		if len(bars) > 0 {
			allBars[tf] = bars
		}
	}

	if len(allBars) == 0 {
		p.log.Debug().Str("symbol", sym).Msg("no OHLCV data — skipping analysis")
		return
	}

	// Check price alerts using the latest available close, preferring 15M for FX.
	if p.priceAlertWatcher != nil {
		var latestClose float64
		tfs := []string{"1H", "4H", "1D", "1W"}
		if p.assetClass(sym) == models.AssetForex {
			tfs = append([]string{"15M"}, tfs...)
		}
		for _, tf := range tfs {
			if bars, ok := allBars[tf]; ok && len(bars) > 0 {
				latestClose = bars[0].Close
				break
			}
		}
		if latestClose > 0 {
			p.priceAlertWatcher.CheckSymbol(ctx, sym, latestClose)
		}
	}

	// Run the rule engine.
	// Storage returns newest first for indicator and level calculations. Rules
	// replay candles chronologically and treat the final bar as current.
	ruleBars := make(map[string][]models.OHLCV, len(allBars))
	for tf, bars := range allBars {
		ordered := make([]models.OHLCV, len(bars))
		for i, b := range bars {
			ordered[len(bars)-1-i] = b
		}
		ruleBars[tf] = ordered
	}
	// Indicators consume the same chronological series as rules and backtests.
	indicators := indicator.Compute(ruleBars)

	// Inject benchmark (SPY) return for relative strength calculation.
	if sym != "SPY" {
		for _, tf := range p.timeframes {
			spyBars, err := p.db.GetOHLCV("SPY", tf, p.cfg.Lookback)
			if err != nil || len(spyBars) < 20 {
				continue
			}
			spyReturn := (spyBars[0].Close - spyBars[19].Close) / spyBars[19].Close
			indicators[tf+":BENCHMARK_RETURN_20"] = spyReturn
		}
	}
	analysisCtx := models.AnalysisContext{
		Symbol:        sym,
		AssetClass:    p.assetClass(sym),
		VolumeQuality: models.VolumeReal,
		Timeframes:    ruleBars,
		Indicators:    indicators,
	}
	if analysisCtx.AssetClass == models.AssetForex {
		analysisCtx.VolumeQuality = p.forexVolume
	}
	if bars := sessionBars(allBars); len(bars) > 0 {
		analysisCtx.Session = market.AsianRange(bars, bars[0].OpenTime)
	}
	primaryCtx := analysisCtx
	if analysisCtx.AssetClass == models.AssetForex && len(ruleBars["15M"]) > 0 {
		primaryCtx = primaryFXContext(analysisCtx)
	}
	signals := p.eng.Run(primaryCtx)
	// The normal multi-timeframe scan intentionally keeps higher-timeframe
	// priority. For FX, also scan 15M by itself so an available 15M setup can
	// still be surfaced alongside an unrelated 1H/4H/D/W setup.
	if analysisCtx.AssetClass == models.AssetForex && len(ruleBars["15M"]) > 0 {
		seen := make(map[string]struct{}, len(signals))
		for _, sig := range signals {
			seen[signalIdentity(sig)] = struct{}{}
		}
		for _, sig := range supplemental15MSignals(p.eng, analysisCtx, seen) {
			signals = append(signals, sig)
		}
	}

	// Detect Wyckoff phase early so it can inform the HTF context filter.
	// During accumulation/markup, even if EMA trend is bearish, we want to allow
	// LONG signals through (the Wyckoff phase overrides pure trend reading).
	var wyckoffPhase wyckoff.Phase
	if bars1D, ok := allBars["1D"]; ok && len(bars1D) >= 50 {
		reversed := make([]models.OHLCV, len(bars1D))
		for i, b := range bars1D {
			reversed[len(bars1D)-1-i] = b
		}
		wa := wyckoff.Analyze(sym, "1D", reversed)
		wyckoffPhase = wa.Phase
	}

	p.recordHTFOpportunities(ctx, signals, allBars, indicators, wyckoffPhase)

	// Effective alert config (profile + per-symbol override).
	effCfg := appconfig.EffectiveAlertConfig(sym, p.profileHolder, p.overrideStore)

	// Profile/override filter: remove signals not allowed by methodology/rule.
	// Uses the merged effective config so that an override can widen the
	// profile's allowed_rules list (not just narrow it).
	if p.profileHolder != nil {
		profile := p.profileHolder.GetProfile(sym)
		signals = p.gate(sym, alertdrop.Profile, signals, func(s []models.Signal) []models.Signal {
			return filterByProfileEffective(s, profile, effCfg)
		}, "")
	}

	// Score threshold gate (per-symbol effective; 0 = no minimum).
	// The Notifier still applies the global score floor to the post-boost score.
	signals = p.gate(sym, alertdrop.Score, signals, func(s []models.Signal) []models.Signal {
		return filterMinScore(s, effCfg.ScoreThreshold)
	}, fmt.Sprintf("threshold=%.1f", effCfg.ScoreThreshold))

	// Empty timeframe lists preserve legacy timeframes while requiring explicit
	// opt-in for 15M signals.
	signals = p.gate(sym, alertdrop.Timeframe, signals, func(s []models.Signal) []models.Signal {
		return filterByTimeframe(s, effCfg.Timeframes)
	}, strings.Join(effCfg.Timeframes, ","))

	// Enrich each signal with ATR-based entry/TP/SL levels (used in notifications).
	// Determine TP/SL multipliers (crypto vs stock)
	tpMult, slMult := 2.0, 1.0
	if p.alertHolder != nil {
		ac := p.alertHolder.Get()
		switch p.assetClass(sym) {
		case models.AssetCrypto:
			tpMult, slMult = ac.CryptoTPMult, ac.CryptoSLMult
		case models.AssetForex:
			tpMult, slMult = ac.ForexTPMult, ac.ForexSLMult
		default:
			tpMult, slMult = ac.StockTPMult, ac.StockSLMult
		}
	}
	if tpMult == 0 {
		tpMult = 2.0
	}
	if slMult == 0 {
		slMult = 1.0
	}
	for i := range signals {
		enrichSignalLevels(&signals[i], allBars, indicators, tpMult, slMult)
		signals[i].AssetClass = analysisCtx.AssetClass
		signals[i].VolumeQuality = analysisCtx.VolumeQuality
		if analysisCtx.AssetClass == models.AssetForex {
			if source, ok := p.forexSources[sym]; ok {
				signals[i].DataProvider = source.DataProvider
				signals[i].ProviderSymbol = source.ProviderSymbol
				signals[i].SourceIdentity = source.SourceIdentity
			}
			signals[i].DataProxy = p.forexProxy && (sym == "XAUUSD" || sym == "XAGUSD")
			if source, ok := p.forexSources[sym]; ok {
				signals[i].DataProxy = source.DataProxy
			}
			if p.profileHolder != nil {
				if spread := p.profileHolder.SpreadOverride(sym); spread != nil {
					signals[i].SpreadPips = *spread
					signals[i].SpreadPipsSet = true
				}
			}
			pip := market.Instrument(sym).PipSize
			if pip > 0 {
				signals[i].TPPips = math.Abs(signals[i].TP-signals[i].EntryPrice) / pip
				signals[i].SLPips = math.Abs(signals[i].SL-signals[i].EntryPrice) / pip
			}
		}
	}

	// MTF 합의 필터: 동적 설정 우선, 없으면 정적 Config 사용
	mtfMin := p.cfg.MTFConsensusMin
	if p.alertHolder != nil {
		mtfMin = p.alertHolder.Get().MTFConsensusMin
	}
	if mtfMin > 1 {
		beforeMTF := len(signals)
		signals = p.gate(sym, alertdrop.MTF, signals, func(s []models.Signal) []models.Signal {
			return filterMTFConsensus(s, mtfMin)
		}, fmt.Sprintf("mtf_min=%d", mtfMin))
		// An already empty batch is not an MTF result. Halt only when this gate removes the last signal.
		if mtfHalted(beforeMTF, len(signals)) {
			return
		}
	}

	// HTF context filter: penalize (or suppress) lower-TF signals that contradict higher-TF trend.
	// Penalty percentage varies by volatility regime if per-regime overrides are set.
	// Wyckoff phase can override: accumulation/markup → allow LONG even if EMA says bearish.
	htfPenaltyPct := 100 // legacy default: full suppress
	if p.tuningHolder != nil {
		tc := p.tuningHolder.Get()
		htfPenaltyPct = tc.HTFFilter.CounterTrendPenaltyPct

		if tc.HTFFilter.UseGradient {
			// Continuous gradient: penalty decreases as volatility increases.
			// penalty = gradient_base * (1 - gradient_scaling/100 * atr_percentile/100)
			if bars1D, ok := allBars["1D"]; ok {
				if currentATR, hasATR := indicators["1D:ATR_14"]; hasATR && currentATR > 0 {
					atrPctl := atrPercentile(bars1D, currentATR, 14, 90)
					if atrPctl >= 0 {
						htfPenaltyPct = int(float64(tc.HTFFilter.GradientBase) * (1.0 - float64(tc.HTFFilter.GradientScaling)/100.0*atrPctl/100.0))
						if htfPenaltyPct < 0 {
							htfPenaltyPct = 0
						}
						if htfPenaltyPct > 100 {
							htfPenaltyPct = 100
						}
					}
				}
			}
		} else {
			// Legacy 3-bucket mode: per-regime override from 1D ATR percentile
			if bars1D, ok := allBars["1D"]; ok {
				if currentATR, hasATR := indicators["1D:ATR_14"]; hasATR && currentATR > 0 {
					pctl := atrPercentile(bars1D, currentATR, 14, 90)
					if pctl >= 0 {
						switch {
						case pctl < float64(tc.VolatilityRegime.LowVolPercentile) && tc.HTFFilter.LowVolPenaltyPct > 0:
							htfPenaltyPct = tc.HTFFilter.LowVolPenaltyPct
						case pctl > float64(tc.VolatilityRegime.HighVolPercentile) && tc.HTFFilter.HighVolPenaltyPct > 0:
							htfPenaltyPct = tc.HTFFilter.HighVolPenaltyPct
						default:
							if tc.HTFFilter.NormalPenaltyPct > 0 {
								htfPenaltyPct = tc.HTFFilter.NormalPenaltyPct
							}
						}
					}
				}
			}
		}
	}
	signals = p.gate(sym, alertdrop.HTF, signals, func(s []models.Signal) []models.Signal {
		return penalizeHTFContext(s, indicators, allBars, wyckoffPhase, htfPenaltyPct)
	}, fmt.Sprintf("phase=%s penalty=%d", wyckoffPhase, htfPenaltyPct))

	// Signal sequence tracking: record each signal and apply bonus for completed sequences
	for i := range signals {
		matches := p.seqTracker.Record(signals[i])
		for _, m := range matches {
			signals[i].Score *= (1.0 + m.Bonus)
			p.log.Debug().
				Str("symbol", sym).
				Str("sequence", m.Name).
				Float64("bonus", m.Bonus).
				Float64("new_score", signals[i].Score).
				Msg("sequence bonus applied")
		}
	}

	// Wyckoff phase context boost: reuse the phase detected above for HTF filter.
	switch wyckoffPhase {
	case wyckoff.PhaseAccumulation, wyckoff.PhaseMarkup:
		for i := range signals {
			if signals[i].Direction == "LONG" {
				signals[i].Score *= 1.2
			}
		}
		p.log.Debug().Str("symbol", sym).Str("phase", string(wyckoffPhase)).Msg("Wyckoff phase boost: LONG +20%")
	case wyckoff.PhaseDistribution, wyckoff.PhaseMarkdown:
		for i := range signals {
			if signals[i].Direction == "SHORT" {
				signals[i].Score *= 1.2
			}
		}
		p.log.Debug().Str("symbol", sym).Str("phase", string(wyckoffPhase)).Msg("Wyckoff phase boost: SHORT +20%")
	}

	// Coiled market detection: boost signals when realized vol << implied vol (VIX).
	if p.tuningHolder != nil {
		tc := p.tuningHolder.Get()
		if tc.CoiledMarket.Enabled {
			if rv, hasRV := indicators["1D:REALIZED_VOL_20"]; hasRV {
				coiled := detectCoiledMarket(rv, p.db, float64(tc.CoiledMarket.RatioThreshold)/100.0)
				if coiled.IsCoiled {
					bonus := 1.0 + float64(tc.CoiledMarket.BonusPct)/100.0
					for i := range signals {
						signals[i].Score *= bonus
					}
					p.log.Debug().Float64("ratio", coiled.Ratio).Msg("coiled market bonus applied")
				}
			}
		}
	}

	// Volume Profile boost: adjust scores based on proximity to HVN/LVN/POC levels.
	applyVolumeProfileBoost(signals, indicators)

	// Volatility regime scoring: adjust scores based on ATR percentile classification.
	if p.tuningHolder != nil {
		tc := p.tuningHolder.Get()
		applyVolatilityRegime(signals, allBars, indicators, tc.VolatilityRegime)
		applyATRSlopeBonus(signals, allBars, indicators, tc.ATRSlope)
	}

	// Compute HTF trend and ATR percentile for signal metadata (#32 Phase 1).
	// These values are already partially computed above; extract them for persistence.
	computedHTFTrend := htfContext(indicators, "1D", allBars)
	if computedHTFTrend == "" {
		computedHTFTrend = htfContext(indicators, "1W", allBars)
	}
	var computedATRPctl float64 = -1
	if bars1D, ok := allBars["1D"]; ok {
		if currentATR, hasATR := indicators["1D:ATR_14"]; hasATR && currentATR > 0 {
			computedATRPctl = atrPercentile(bars1D, currentATR, 14, 90)
		}
	}
	for i := range signals {
		signals[i].HTFTrend = computedHTFTrend
		signals[i].ATRPercentile = computedATRPctl
	}

	// Paper trading: open new positions and check existing TP/SL.
	if p.paperTrader != nil {
		p.paperTrader.OnSignals(signals)
		p.paperTrader.CheckPositions(sym, allBars)
	}

	if len(signals) == 0 {
		p.log.Debug().Str("symbol", sym).Msg("no signals")
		return
	}

	p.log.Info().
		Str("symbol", sym).
		Int("signals", len(signals)).
		Float64("top_score", signals[0].Score).
		Msg("signals detected")

	// AI enrichment: Claude interprets high-scoring signal groups.
	group := interpreter.SignalGroup{
		Symbol:     sym,
		Signals:    signals,
		Indicators: indicators,
	}
	enriched := p.interp.Enrich(ctx, []interpreter.SignalGroup{group})
	if ctx.Err() != nil {
		return
	}

	// Persist signals for chart dashboard markers (after AI enrichment).
	// Only save signals above MinScore and not within the cooldown window.
	if p.sigSaver != nil {
		for i := range enriched {
			if enriched[i].Score < p.cfg.SignalMinScore {
				continue
			}
			key := enriched[i].Symbol + ":" + enriched[i].Rule
			p.sigCooldownMu.Lock()
			last := p.sigLastSaved[key]
			canSave := time.Since(last) >= p.cfg.SignalCooldown
			if canSave {
				p.sigLastSaved[key] = time.Now()
			}
			p.sigCooldownMu.Unlock()
			if !canSave {
				continue
			}
			id, err := p.sigSaver.SaveSignal(enriched[i])
			if err != nil {
				p.log.Warn().Err(err).Str("symbol", sym).Msg("signal save failed")
				continue
			}
			enriched[i].ID = id
		}
	}

	// Broadcast enriched signals to connected WebSocket clients.
	if p.broadcaster != nil {
		for i := range enriched {
			p.broadcaster.Broadcast("signal", enriched[i])
		}
	}

	// Notify: filters by score threshold and cooldown.
	p.notif.Notify(ctx, enriched)

	// Execution dispatch (Phase 2): after notifier handling, fan out every
	// enriched signal as a TradeSignal envelope. The dispatcher is responsible
	// for kill-switch checks, dedup, per-plugin filtering, and HMAC signing —
	// the pipeline simply converts + calls Dispatch in a fire-and-forget loop.
	if p.dispatcher != nil {
		for i := range enriched {
			p.dispatcher.Dispatch(ctx, models.ToTradeSignal(enriched[i]))
		}
	}
}

func signalIdentity(sig models.Signal) string {
	return sig.Rule + "\x00" + sig.Timeframe + "\x00" + sig.Direction
}

func primaryFXContext(ctx models.AnalysisContext) models.AnalysisContext {
	if ctx.AssetClass != models.AssetForex || len(ctx.Timeframes["15M"]) == 0 {
		return ctx
	}
	primary := ctx
	primary.Timeframes = make(map[string][]models.OHLCV, len(ctx.Timeframes)-1)
	for timeframe, bars := range ctx.Timeframes {
		if timeframe != "15M" {
			primary.Timeframes[timeframe] = bars
		}
	}
	primary.Indicators = make(map[string]float64, len(ctx.Indicators))
	for key, value := range ctx.Indicators {
		if !strings.HasPrefix(key, "15M:") {
			primary.Indicators[key] = value
		}
	}
	return primary
}

func supplemental15MSignals(eng *engine.RuleEngine, ctx models.AnalysisContext, seen map[string]struct{}) []models.Signal {
	bars := ctx.Timeframes["15M"]
	if eng == nil || ctx.AssetClass != models.AssetForex || len(bars) == 0 {
		return nil
	}
	fineCtx := ctx
	fineCtx.Timeframes = map[string][]models.OHLCV{"15M": bars}
	fineCtx.Indicators = make(map[string]float64)
	for key, value := range ctx.Indicators {
		if strings.HasPrefix(key, "15M:") {
			fineCtx.Indicators[key] = value
		} else if !strings.Contains(key, ":") {
			fineCtx.Indicators[key] = value
		}
	}
	var additional []models.Signal
	for _, sig := range eng.Run(fineCtx) {
		if sig.Timeframe != "15M" {
			continue
		}
		key := signalIdentity(sig)
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		additional = append(additional, sig)
	}
	return additional
}

// sessionBars uses the finest available intraday data for Asian session ranges.
// 15M candles are preferred when present; 1H remains the compatibility fallback.
func sessionBars(allBars map[string][]models.OHLCV) []models.OHLCV {
	if bars := allBars["15M"]; len(bars) > 0 {
		return bars
	}
	return allBars["1H"]
}

// gate runs a batch filter and records one Event per removed signal.
// Score is not part of identity, so an HTF penalty that keeps the signal is not a drop.
func (p *Pipeline) gate(
	sym string,
	r alertdrop.Reason,
	in []models.Signal,
	filter func([]models.Signal) []models.Signal,
	detail string,
) []models.Signal {
	before := append([]models.Signal(nil), in...)
	out := filter(in)
	dropped := removed(before, out)
	if len(dropped) == 0 {
		return out
	}
	store := p.drops
	if store == nil {
		store = alertdrop.Nop{}
	}
	for _, sig := range dropped {
		ev := alertdrop.Of(r, sig)
		if ev.Symbol == "" {
			ev.Symbol = sym
		}
		if detail != "" {
			ev = ev.WithDetail(detail)
		}
		store.Record(ev)
	}
	p.log.Debug().
		Str("symbol", sym).
		Int("filtered", len(dropped)).
		Str("reason", r.Code()).
		Str("detail", detail).
		Msg("alert gate removed signals")
	return out
}

// mtfHalted reports whether the MTF gate emptied a batch that still had signals.
func mtfHalted(before, after int) bool {
	return before > 0 && after == 0
}

// removed returns signals present in before but not in after.
// Identity is rule, timeframe, and direction. When a kept signal's score changed,
// it still counts as kept. Extra copies of the same identity are the drops, and
// a copy whose score is still present in after is preferred as the kept one.
func removed(before, after []models.Signal) []models.Signal {
	type key struct{ rule, tf, dir string }
	groupedBefore := map[key][]models.Signal{}
	groupedAfter := map[key][]models.Signal{}
	var keys []key
	seen := map[key]bool{}
	for _, sig := range before {
		k := key{sig.Rule, sig.Timeframe, sig.Direction}
		if !seen[k] {
			seen[k] = true
			keys = append(keys, k)
		}
		groupedBefore[k] = append(groupedBefore[k], sig)
	}
	for _, sig := range after {
		k := key{sig.Rule, sig.Timeframe, sig.Direction}
		groupedAfter[k] = append(groupedAfter[k], sig)
	}
	var out []models.Signal
	for _, k := range keys {
		b := groupedBefore[k]
		a := groupedAfter[k]
		if len(b) <= len(a) {
			continue
		}
		used := make([]bool, len(b))
		matched := 0
		for _, kept := range a {
			for i := range b {
				if used[i] || b[i].Score != kept.Score {
					continue
				}
				used[i] = true
				matched++
				break
			}
		}
		rewrites := len(a) - matched
		for i := range b {
			if used[i] {
				continue
			}
			if rewrites > 0 {
				rewrites--
				continue
			}
			out = append(out, b[i])
		}
	}
	return out
}

// filterMinScore keeps signals at or above threshold.
// threshold <= 0 keeps every signal.
func filterMinScore(signals []models.Signal, threshold float64) []models.Signal {
	if threshold <= 0 {
		return signals
	}
	kept := signals[:0]
	for _, sig := range signals {
		if sig.Score >= threshold {
			kept = append(kept, sig)
		}
	}
	return kept
}

// filterMTFConsensus returns only signals whose direction has signals
// from at least minTFs distinct timeframes. NEUTRAL signals are always kept.
func filterMTFConsensus(signals []models.Signal, minTFs int) []models.Signal {
	dirTFs := make(map[string]map[string]struct{})
	for _, sig := range signals {
		if sig.Direction == "NEUTRAL" {
			continue
		}
		if dirTFs[sig.Direction] == nil {
			dirTFs[sig.Direction] = make(map[string]struct{})
		}
		dirTFs[sig.Direction][sig.Timeframe] = struct{}{}
	}
	out := signals[:0]
	for _, sig := range signals {
		if sig.Direction == "NEUTRAL" || len(dirTFs[sig.Direction]) >= minTFs {
			out = append(out, sig)
		}
	}
	return out
}

// htfContext determines the higher-timeframe trend direction from EMA_50/EMA_200,
// current price position, and ADX trend strength.
//
// Returns "LONG" (uptrend), "SHORT" (downtrend), or "" (ranging/unknown).
//
// ADX integration:
//   - ADX < 20 → ranging regardless of EMA position (weak/no trend)
//   - ADX >= 20 → use EMA_50 vs EMA_200 + price position for direction
//
// Without ADX data, falls back to pure EMA logic.
func htfContext(indicators map[string]float64, tf string, bars map[string][]models.OHLCV) string {
	ema50, has50 := indicators[tf+":EMA_50"]
	ema200, has200 := indicators[tf+":EMA_200"]
	if !has50 || !has200 {
		return "" // insufficient data
	}

	b, ok := bars[tf]
	if !ok || len(b) == 0 {
		return ""
	}
	price := b[0].Close // most recent bar (bars are in DESC order in pipeline)

	// ADX check: if trend strength is weak, classify as ranging
	if adxVal, hasADX := indicators[tf+":ADX_14"]; hasADX && adxVal < 20 {
		return "" // ADX below 20 = no meaningful trend
	}

	if ema50 > ema200 && price > ema50 {
		return "LONG"
	}
	if ema50 < ema200 && price < ema50 {
		return "SHORT"
	}
	return "" // ranging
}

// penalizeHTFContext penalizes (or removes) lower-timeframe (15M, 1H, 4H) signals
// that contradict the higher-timeframe (1D, 1W) trend direction.
//
// penaltyPct controls behavior:
//   - 0   = no penalty (all signals pass through unchanged)
//   - 100 = full suppress (counter-trend signals removed entirely, legacy behavior)
//   - 50  = reduce counter-trend signal scores by 50%
//
// HTF signals (1D, 1W) and NEUTRAL signals are never penalized.
// If no clear HTF trend is detected, all signals pass.
//
// Wyckoff phase override: during accumulation/markup, even if EMA says bearish,
// the filter allows LONG signals through (trend overridden to ranging).
// During distribution/markdown, SHORT signals are allowed even if EMA says bullish.
func penalizeHTFContext(signals []models.Signal, indicators map[string]float64, bars map[string][]models.OHLCV, phase wyckoff.Phase, penaltyPct int) []models.Signal {
	if penaltyPct == 0 {
		return signals // no penalty — pass all signals through
	}

	_, trend := effectiveHTFContext(indicators, bars, phase)

	if trend == "" {
		return signals // ranging, no data, or Wyckoff override — pass everything through
	}

	out := make([]models.Signal, 0, len(signals))
	for _, sig := range signals {
		// Always keep NEUTRAL, 1D, and 1W signals unchanged
		if sig.Direction == "NEUTRAL" || sig.Timeframe == "1D" || sig.Timeframe == "1W" {
			out = append(out, sig)
			continue
		}
		// Aligned with HTF trend → keep unchanged
		if sig.Direction == trend {
			out = append(out, sig)
			continue
		}
		// Counter-trend LTF signal: apply penalty
		if penaltyPct >= 100 {
			continue // full suppress — remove signal entirely
		}
		sig.Score *= (1.0 - float64(penaltyPct)/100.0)
		out = append(out, sig)
	}
	return out
}

// effectiveHTFContext shares the exact raw and Wyckoff-adjusted context between
// the live filter and pre-filter observations. Empty effective trend means no penalty.
func effectiveHTFContext(indicators map[string]float64, bars map[string][]models.OHLCV, phase wyckoff.Phase) (string, string) {
	// Determine HTF trend: prefer 1D, fall back to 1W
	trend := htfContext(indicators, "1D", bars)
	if trend == "" {
		trend = htfContext(indicators, "1W", bars)
	}

	raw := trend

	// Wyckoff phase override: if phase contradicts or qualifies the EMA trend,
	// relax the filter to allow aligned signals through.
	switch phase {
	case wyckoff.PhaseAccumulation, wyckoff.PhaseMarkup:
		if trend == "SHORT" {
			trend = "" // override: accumulation in a bearish EMA = early reversal, allow LONG
		}
	case wyckoff.PhaseDistribution, wyckoff.PhaseMarkdown:
		if trend == "LONG" {
			trend = "" // override: distribution in a bullish EMA = early reversal, allow SHORT
		}
	}

	return raw, trend
}

// filterHTFContext is the legacy wrapper that fully suppresses counter-trend signals.
// It is kept for backward compatibility with tests.
func filterHTFContext(signals []models.Signal, indicators map[string]float64, bars map[string][]models.OHLCV, phase wyckoff.Phase) []models.Signal {
	return penalizeHTFContext(signals, indicators, bars, phase, 100)
}

// enrichSignalLevels fills sig.EntryPrice, sig.TP, and sig.SL using ATR(14).
//
//	TP = entry ± ATR × tpMult
//	SL = entry ∓ ATR × slMult
//
// allBars is expected in DESC order (index 0 = most recent bar).
// A signal with Direction == "NEUTRAL" or an unavailable ATR is left unchanged.
func enrichSignalLevels(sig *models.Signal, allBars map[string][]models.OHLCV, indicators map[string]float64, tpMult, slMult float64) {
	if sig.Direction == "NEUTRAL" {
		return
	}
	bars, ok := allBars[sig.Timeframe]
	if !ok || len(bars) == 0 {
		return
	}
	atr := indicators[sig.Timeframe+":ATR_14"]
	if atr <= 0 {
		return
	}
	entry := bars[0].Close
	sig.EntryPrice = entry
	if sig.Direction == "LONG" {
		sig.TP = entry + atr*tpMult
		sig.SL = entry - atr*slMult
	} else {
		sig.TP = entry - atr*tpMult
		sig.SL = entry + atr*slMult
	}
}
