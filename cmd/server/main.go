// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ju571nK - https://github.com/Ju571nK/ChartNagari

package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/Ju571nK/Chatter/internal/alertdrop"
	"github.com/Ju571nK/Chatter/internal/analyst"
	"github.com/Ju571nK/Chatter/internal/api"
	"github.com/Ju571nK/Chatter/internal/backtest"
	"github.com/Ju571nK/Chatter/internal/buildinfo"
	"github.com/Ju571nK/Chatter/internal/calendar"
	"github.com/Ju571nK/Chatter/internal/collector"
	appconfig "github.com/Ju571nK/Chatter/internal/config"
	"github.com/Ju571nK/Chatter/internal/engine"
	"github.com/Ju571nK/Chatter/internal/execution"
	"github.com/Ju571nK/Chatter/internal/history"
	"github.com/Ju571nK/Chatter/internal/hub"
	"github.com/Ju571nK/Chatter/internal/interpreter"
	"github.com/Ju571nK/Chatter/internal/llm"
	"github.com/Ju571nK/Chatter/internal/marks"
	"github.com/Ju571nK/Chatter/internal/mcp"
	candlestick "github.com/Ju571nK/Chatter/internal/methodology/candlestick"
	general_ta "github.com/Ju571nK/Chatter/internal/methodology/general_ta"
	"github.com/Ju571nK/Chatter/internal/methodology/ict"
	"github.com/Ju571nK/Chatter/internal/methodology/smc"
	"github.com/Ju571nK/Chatter/internal/methodology/wyckoff"
	"github.com/Ju571nK/Chatter/internal/notifier"
	"github.com/Ju571nK/Chatter/internal/ollama"
	"github.com/Ju571nK/Chatter/internal/paper"
	"github.com/Ju571nK/Chatter/internal/pipeline"
	"github.com/Ju571nK/Chatter/internal/pricealert"
	"github.com/Ju571nK/Chatter/internal/report"
	"github.com/Ju571nK/Chatter/internal/rule"
	"github.com/Ju571nK/Chatter/internal/storage"
	"github.com/Ju571nK/Chatter/pkg/models"
)

func main() {
	migrateOnly := flag.Bool("migrate-settings-only", false, "migrate legacy environment to YAML without starting services")
	flag.Parse()
	if *migrateOnly {
		if _, err := appconfig.MigrateSettings(".env", "config/settings.yaml"); err != nil {
			log.Fatal().Err(err).Msg("settings migration failed")
		}
		fmt.Println("Settings migration complete; no services started.")
		return
	}
	// ── Load config ────────────────────────────────────────────────────
	cfg, err := appconfig.Load(".env", "config")
	if err != nil {
		log.Fatal().Err(err).Msg("failed to load config")
	}
	if _, err := appconfig.InitializeDXY("config/watchlist.yaml", &cfg.Watchlist); err != nil {
		log.Fatal().Err(err).Msg("failed to initialize DXY watchlist")
	}

	// ── 로거 초기화 ──────────────────────────────────────────────────
	if err := appconfig.ValidateRemoteSettings(cfg.StartupSettings); err != nil {
		log.Fatal().Err(err).Msg("invalid remote access settings")
	}
	level, _ := zerolog.ParseLevel(cfg.LogLevel)
	zerolog.SetGlobalLevel(level)
	if cfg.Env == "production" {
		log.Logger = zerolog.New(os.Stdout).With().Timestamp().Logger()
	} else {
		log.Logger = log.Output(zerolog.ConsoleWriter{Out: os.Stdout, TimeFormat: time.RFC3339})
	}

	log.Info().
		Str("version", api.ProductVersion()).
		Str("commit", buildinfo.Revision()).
		Str("build_id", buildinfo.BuildID).
		Str("author", buildinfo.Author).
		Str("env", cfg.Env).
		Msg("Chart Nagari server starting")

	// ── SQLite 초기화 ────────────────────────────────────────────────
	db, err := storage.New(cfg.DBPath)
	if err != nil {
		log.Fatal().Err(err).Str("path", cfg.DBPath).Msg("failed to initialize DB")
	}
	defer db.Close()
	log.Info().Str("path", cfg.DBPath).Msg("SQLite connected")

	overrideStore := storage.NewSymbolOverrideStore(db)
	messageTemplateStore := storage.NewSymbolMessageTemplateStore(db)

	// Signal performance tracking (v2.9).
	markStore := storage.NewSignalMarkStore(db)
	markAggregator := marks.NewAggregator(db, markStore)

	// A nil *AlertDropStore must not be stored in the interface. Nop stays the default.
	drops := alertdrop.Store(alertdrop.Nop{})
	if db != nil {
		if ds := storage.NewAlertDropStore(db, storage.AlertDropOptions{Log: log.Logger}); ds != nil {
			drops = ds
			defer func() {
				// ctx is already cancelled when this runs, so the drain uses its own timeout.
				closeCtx, cancelClose := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancelClose()
				if err := ds.Close(closeCtx); err != nil {
					log.Warn().Err(err).Msg("alert drop writer did not drain")
				}
			}()
		}
	}

	// ── 컨텍스트 (SIGINT/SIGTERM 감지) ───────────────────────────────
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	// ── 수집기 시작 (goroutine) ──────────────────────────────────────
	stockSymbols := cfg.EnabledStockSymbols()
	allSymbols := append(cfg.EnabledCryptoSymbols(), stockSymbols...)

	watchRuntime := collector.NewRuntime(cfg.Watchlist)
	calFetcher := calendar.New(cfg.Finnhub.APIKey, cfg.FMP.APIKey, db, log.Logger)
	calFetcher.SetForexSymbols(cfg.EnabledForexSymbols())
	var forexStatusMu sync.RWMutex
	configuredForexProvider := cfg.Forex.Provider
	forexProviderChanged := false
	forexSourceChanged := false
	forexIssues := map[string]string{}
	forexReadySymbols := map[string]bool{}
	forexState := map[string]any{"provider": cfg.Forex.EffectiveProvider(), "configured_provider": configuredForexProvider, "state": "rebackfilling", "volume_quality": "none"}
	setForexIssues := func(issues map[string]string, symbols []string) {
		forexStatusMu.Lock()
		defer forexStatusMu.Unlock()
		forexIssues = issues
		forexReadySymbols = map[string]bool{}
		for _, symbol := range symbols {
			ready := true
			for series := range issues {
				if strings.HasPrefix(series, symbol+"/") {
					ready = false
					break
				}
			}
			forexReadySymbols[symbol] = ready
		}
		forexState["series_issues"] = forexIssues
		forexState["ready_symbols"] = forexReadySymbols
	}
	setForexState := func(provider, state, detail string) {
		forexStatusMu.Lock()
		defer forexStatusMu.Unlock()
		quality := "none"
		if provider == "oanda" {
			quality = "tick"
		}
		forexState = map[string]any{"provider": provider, "configured_provider": configuredForexProvider, "state": state, "message": detail, "volume_quality": quality, "proxy_metals": provider == "yahoo", "provider_changed": forexProviderChanged, "source_changed": forexSourceChanged, "series_issues": forexIssues, "ready_symbols": forexReadySymbols}
	}

	// ── Index (VIX) data collector — 1D only, not included in pipeline ──
	// Index collection is started per watchlist generation below.

	// ── AlphaVantage 20년 일봉 수집기 (1회 실행) ─────────────────────
	if cfg.AlphaVantage.APIKey != "" {
		avCollector := collector.NewAlphaVantageCollector(cfg.AlphaVantage.APIKey, db, []string{"SPY"})
		go avCollector.Start(ctx)
		log.Info().Msg("AlphaVantage collector started (SPY 20-year daily)")
	}

	// ── 룰 엔진 구성 ─────────────────────────────────────────────────
	// Collect all rules into a slice so they can be shared with the backtest engine.
	allRules := []rule.AnalysisRule{
		// General TA
		&general_ta.RSIOverboughtOversoldRule{},
		&general_ta.RSIDivergenceRule{},
		&general_ta.EMACrossRule{},
		&general_ta.SupportResistanceBreakoutRule{},
		&general_ta.FibonacciConfluenceRule{},
		&general_ta.VolumeSpikeRule{},
		&general_ta.VSAEffortCandleRule{},
		// ICT
		&ict.ICTOrderBlockRule{},
		&ict.ICTFairValueGapRule{},
		&ict.ICTLiquiditySweepRule{},
		&ict.ICTBreakerBlockRule{},
		ict.NewICTKillZoneRule(),
		&ict.ICTOTERule{},
		&ict.ICTAMDSessionRule{},
		// Wyckoff
		&wyckoff.WyckoffAccumulationRule{},
		&wyckoff.WyckoffDistributionRule{},
		&wyckoff.WyckoffSpringRule{},
		&wyckoff.WyckoffUpthrustRule{},
		&wyckoff.WyckoffVolumeAnomalyRule{},
		// SMC
		&smc.SMCBOSRule{},
		&smc.SMCChoCHRule{},
		// Candlestick
		&candlestick.DojiRule{},
		&candlestick.HammerRule{},
		&candlestick.HangingManRule{},
		&candlestick.ShootingStarRule{},
		&candlestick.InvertedHammerRule{},
		&candlestick.MarubozuRule{},
		&candlestick.BullishEngulfingRule{},
		&candlestick.BearishEngulfingRule{},
		&candlestick.BullishHaramiRule{},
		&candlestick.BearishHaramiRule{},
		&candlestick.MorningStarRule{},
		&candlestick.EveningStarRule{},
		&candlestick.ThreeWhiteSoldiersRule{},
		&candlestick.ThreeBlackCrowsRule{},
	}

	eng := engine.New(toEngineConfig(cfg.Rules))
	for _, r := range allRules {
		eng.Register(r)
	}

	// ── WebSocket Hub ─────────────────────────────────────────────────
	wsHub := hub.New(log.Logger)
	go wsHub.Run()

	// ── AlertConfig 홀더 ──────────────────────────────────────────────
	alertHolder := appconfig.NewAlertConfigHolder(cfg.Alert)

	// ── Signal Tuning 홀더 ────────────────────────────────────────────
	tuningCfg, err := appconfig.LoadSignalTuning("config/signal_tuning.yaml")
	if err != nil {
		log.Warn().Err(err).Msg("failed to load signal_tuning.yaml — using defaults")
		tuningCfg = appconfig.DefaultSignalTuning()
	}
	tuningHolder := appconfig.NewSignalTuningHolder(tuningCfg)
	log.Info().
		Int("htf_penalty", tuningCfg.HTFFilter.CounterTrendPenaltyPct).
		Int("low_vol_pctl", tuningCfg.VolatilityRegime.LowVolPercentile).
		Int("high_vol_pctl", tuningCfg.VolatilityRegime.HighVolPercentile).
		Msg("signal tuning config loaded")

	// ── Symbol Profiles 홀더 ──────────────────────────────────────────
	profilesCfg, err := appconfig.LoadSymbolProfiles("config/symbol_profiles.yaml")
	if err != nil {
		log.Warn().Err(err).Msg("failed to load symbol_profiles.yaml — using defaults")
		profilesCfg = appconfig.SymbolProfilesConfig{}
	}
	profileHolder := appconfig.NewSymbolProfilesHolder(profilesCfg)
	profileHolder.SetWatchlist(cfg.Watchlist)
	log.Info().
		Int("profiles", len(profilesCfg.Profiles)).
		Int("overrides", len(profilesCfg.SymbolOverrides)).
		Msg("symbol profiles loaded")

	// ── 알림 시스템 ───────────────────────────────────────────────────
	notifCfg := notifier.Config{
		ScoreThreshold: cfg.Rules.Scoring.Thresholds["strong"],
		CooldownDur:    time.Duration(cfg.Alert.CooldownHours) * time.Hour,
	}
	if notifCfg.ScoreThreshold == 0 {
		notifCfg.ScoreThreshold = 12.0
	}
	if notifCfg.CooldownDur == 0 {
		notifCfg.CooldownDur = 4 * time.Hour
	}
	notif := notifier.New(notifCfg, log.Logger)
	notif.SetAlertConfigHolder(alertHolder)
	notif.WithProfileHolder(profileHolder)
	notif.WithOverrideStore(overrideStore)
	notif.WithMarkStore(markStore)
	notif.WithDropStore(drops)

	if cfg.Telegram.BotToken != "" && cfg.Telegram.ChatID != "" {
		notif.Register(notifier.NewTelegramSender(cfg.Telegram.BotToken, cfg.Telegram.ChatID).WithTemplateStore(messageTemplateStore))
		log.Info().Msg("Telegram notifications enabled")
	}
	if cfg.Discord.WebhookURL != "" {
		publicURL := cfg.StartupSettings["CHARTNAGARI_URL"]
		notif.Register(notifier.NewDiscordSender(cfg.Discord.WebhookURL).WithPublicURL(publicURL))
		log.Info().Str("chartnagari_url", publicURL).Msg("Discord notifications enabled")
		if notifier.ReviewPendingURL(publicURL) == "" {
			log.Warn().Msg("Discord Took/Skipped link omitted: set clients.CHARTNAGARI_URL to a reachable origin and restart the server")
		} else if notifier.PublicURLIsLoopback(publicURL) {
			log.Warn().Str("chartnagari_url", publicURL).Msg("Discord Took/Skipped link uses a loopback host; phones opening Discord will not reach it")
		}
	}

	// ── AI 해석 레이어 ────────────────────────────────────────────────
	interp := interpreter.New(cfg.Anthropic.APIKey, cfg.Anthropic.MinScore, cfg.Language)
	if cfg.Anthropic.APIKey != "" {
		log.Info().Float64("min_score", cfg.Anthropic.MinScore).Msg("Claude AI interpretation enabled")
	} else {
		log.Info().Msg("Claude AI interpretation disabled (ANTHROPIC_API_KEY not set)")
	}

	// ── 페이퍼 트레이딩 엔진 ──────────────────────────────────────────────
	paperTrader := paper.New(db, log.Logger)

	// ── Trade Execution Dispatcher (Phase 2) ─────────────────────────────
	// Load execution.yaml (missing file → disabled config with no plugins).
	// Wire: ExecutionHolder → DedupStore → Dispatcher → FeedbackIdempotency.
	// The dispatcher is always constructed; individual dispatches are gated by
	// ExecutionConfig.Enabled + KillSwitch so an empty config is a no-op.
	execPath := "config/execution.yaml"
	execCfg, err := appconfig.LoadExecutionConfig(execPath)
	if err != nil {
		log.Warn().Err(err).Str("path", execPath).Msg("failed to load execution config — using disabled default")
		execCfg = appconfig.ExecutionConfig{}
	}
	execHolder := appconfig.NewExecutionHolder(execPath, execCfg)
	dedupStore := execution.NewDedupStore(db.Conn(), execCfg.DedupWindow())
	dispatcher := execution.New(execHolder, dedupStore, execution.Options{Logger: log.Logger})
	feedbackIdem := execution.NewFeedbackIdempotency(db.Conn())
	execState := execution.NewStateStore(db.Conn())
	dedupCleaner := execution.NewDedupCleaner(dedupStore, log.Logger)
	go dedupCleaner.Run(ctx)
	log.Info().
		Bool("enabled", execCfg.Enabled).
		Bool("kill_switch", execCfg.KillSwitch).
		Int("plugins", len(execCfg.Plugins)).
		Msg("execution dispatcher wired")

	// ── 분석 파이프라인 시작 ──────────────────────────────────────────
	runtimeDone := make(chan struct{})
	go func() {
		defer close(runtimeDone)
		watchRuntime.Run(ctx, func(workerCtx context.Context, wl appconfig.WatchlistConfig) {
			generation := &appconfig.Config{Watchlist: wl}
			cryptoSymbols, stockSymbols, forexSymbols := generation.EnabledCryptoSymbols(), generation.EnabledStockSymbols(), generation.EnabledForexSymbols()
			calFetcher.SetForexSymbols(forexSymbols)
			indexSymbols := generation.EnabledIndexSymbols()
			timeframes := wl.Timeframes
			legacyTimeframes := collector.LegacyTimeframes(timeframes)
			var workers sync.WaitGroup
			start := func(run func(context.Context)) { workers.Add(1); go func() { defer workers.Done(); run(workerCtx) }() }
			if len(indexSymbols) > 0 {
				start(collector.NewYahooCollector(db, indexSymbols, []string{"1D"}, cfg.Yahoo.PollInterval).Start)
			}
			if len(cryptoSymbols) > 0 {
				start(collector.NewBinanceCollector(db, cryptoSymbols, legacyTimeframes).Start)
			}
			if len(stockSymbols) > 0 {
				if cfg.Tiingo.APIKey != "" {
					stocks := collector.NewTiingoCollector(cfg.Tiingo.APIKey, db, stockSymbols, legacyTimeframes, cfg.Tiingo.PollInterval)
					stocks.SetStateFile(filepath.Join(filepath.Dir(cfg.DBPath), "tiingo_state.json"))
					start(stocks.Start)
				} else {
					start(collector.NewYahooCollector(db, stockSymbols, legacyTimeframes, cfg.Yahoo.PollInterval).Start)
				}
			}
			forexSettings, settingsErr := appconfig.LoadSettings("config/settings.yaml")
			if settingsErr != nil {
				log.Error().Err(settingsErr).Msg("Forex settings read failed")
				setForexState("unknown", "error", "settings unreadable")
			}
			forexConfig := cfg.Forex
			if forexSettings != nil {
				forexConfig = appconfig.ForexConfig{Provider: forexSettings.Forex.Provider, OANDA: appconfig.OANDAConfig{Token: forexSettings.Forex.OANDA.Token, Environment: forexSettings.Forex.OANDA.Environment}}
			}
			provider := forexConfig.EffectiveProvider()
			forexStatusMu.Lock()
			forexProviderChanged, forexSourceChanged = false, false
			forexStatusMu.Unlock()
			pending := map[string]string{}
			for _, symbol := range forexSymbols {
				for _, tf := range timeframes {
					pending[symbol+"/"+tf] = "pending"
				}
			}
			setForexIssues(pending, forexSymbols)
			identities := map[string]string{}
			pipelineSources := map[string]models.Signal{}
			for _, entry := range wl.Symbols.Forex {
				if !entry.Enabled {
					continue
				}
				source := collector.SourceForForex(entry, provider, forexConfig.OANDA.Environment, forexConfig.OANDA.Token)
				identities[entry.Symbol] = source.Identity
				pipelineSources[entry.Symbol] = models.Signal{DataProvider: source.Provider, ProviderSymbol: source.ProviderSymbol, SourceIdentity: source.Identity, DataProxy: source.Proxy}
			}
			paperTrader.SetForexSources(identities)
			var forexSymbolReady func(string) bool
			forexStatusMu.Lock()
			configuredForexProvider = forexConfig.Provider
			forexStatusMu.Unlock()
			quality := models.VolumeNone
			if provider == "oanda" {
				quality = models.VolumeTick
			}
			if len(forexSymbols) == 0 && settingsErr == nil {
				setForexState(provider, "ready", "")
			}
			if len(forexSymbols) > 0 && settingsErr == nil {
				previousProvider, previousErr := db.ForexProvider()
				if previousErr != nil {
					log.Warn().Err(previousErr).Msg("Forex prior provider unavailable")
				}
				if changed, err := db.EnsureForexSources(provider, identities); err != nil {
					log.Error().Err(err).Msg("Forex provider transition failed")
					setForexState(provider, "error", "provider transition failed")
				} else {
					forexStatusMu.Lock()
					forexProviderChanged = previousProvider != "" && previousProvider != provider
					forexSourceChanged = changed
					forexStatusMu.Unlock()
					if changed {
						log.Warn().Str("provider", provider).Msg("Forex source changed; purged FX candles for backfill")
					}
					setForexState(provider, "rebackfilling", "")
					if provider == "oanda" {
						if forexConfig.OANDA.Token == "" {
							setForexState(provider, "error", "OANDA token required")
						} else {
							fx := collector.NewOANDACollector(db, wl.Symbols.Forex, timeframes, cfg.Yahoo.PollInterval, forexConfig.OANDA.Token, forexConfig.OANDA.Environment)
							forexSymbolReady = fx.Ready
							fx.OnStatus(func(issues map[string]string) { setForexIssues(issues, forexSymbols) })
							fx.OnError(func(err error) {
								state := "degraded"
								if errors.Is(err, collector.ErrOANDATokenRejected) {
									state = "error"
								}
								setForexState(provider, state, err.Error())
							})
							fx.OnSuccess(func() { setForexState(provider, "ready", "") })
							start(fx.Start)
						}
					} else {
						fx := collector.NewYahooFXCollector(db, wl.Symbols.Forex, timeframes, cfg.Yahoo.PollInterval)
						forexSymbolReady = fx.Ready
						fx.OnStatus(func(issues map[string]string) { setForexIssues(issues, forexSymbols) })
						fx.OnError(func(err error) { setForexState(provider, "degraded", err.Error()) })
						fx.OnSuccess(func() { setForexState(provider, "ready", "") })
						start(fx.Start)
					}
				}
			}
			allSymbols := append(append(cryptoSymbols, stockSymbols...), forexSymbols...)
			if len(allSymbols) > 0 {
				pipe := pipeline.New(
					pipeline.DefaultConfig(),
					db,
					eng,
					interp,
					notif,
					allSymbols,
					timeframes,
					log.Logger,
				)
				pipe.SetSignalSaver(db)
				pipe.SetHTFOpportunitySaver(db)
				pipe.SetPaperTrader(paperTrader)
				priceWatcher := pricealert.New(db, notif, log.Logger)
				pipe.SetPriceAlertWatcher(priceWatcher)
				pipe.SetBroadcaster(wsHub)
				pipe.SetAlertConfigHolder(alertHolder)
				pipe.SetSymbolProfiles(profileHolder)
				pipe.SetOverrideStore(overrideStore)
				pipe.SetSignalTuningHolder(tuningHolder)
				pipe.SetForwardReturnStore(db, db)
				pipe.SetCryptoSymbols(cryptoSymbols)
				pipe.SetForexSymbols(forexSymbols, quality, provider == "yahoo")
				pipe.SetForexSources(pipelineSources)
				pipe.SetForexSymbolReady(forexSymbolReady)
				pipe.SetForexReady(func() bool {
					forexStatusMu.RLock()
					defer forexStatusMu.RUnlock()
					return forexState["state"] == "ready" && forexState["provider"] == provider
				})
				pipe.SetIndexSymbols(indexSymbols)
				pipe.SetExecutionDispatcher(dispatcher)
				pipe.WithDropStore(drops)
				start(pipe.Run)
				log.Info().
					Strs("symbols", allSymbols).
					Dur("interval", pipeline.DefaultConfig().Interval).
					Msg("analysis pipeline started")
			}
			<-workerCtx.Done()
			workers.Wait()
		})
	}()
	defer func() { cancel(); <-runtimeDone }()

	// ── 경제 캘린더 ───────────────────────────────────────────────────
	if cfg.Finnhub.APIKey != "" || cfg.FMP.APIKey != "" {
		calProvider := "finnhub"
		if cfg.FMP.APIKey != "" {
			calProvider = "fmp"
		}
		go calFetcher.Run(ctx)
		alertWindow := time.Duration(cfg.Finnhub.AlertWindowMinutes) * time.Minute
		calWatcher := calendar.NewWatcher(db, notif, alertWindow, log.Logger)
		go calWatcher.Run(ctx)
		// Annotate outgoing signal alerts when a high-impact event is within the
		// same window. Fail-open inside the Notifier, so no extra guarding here.
		notif.WithMacroStore(macroLookup{db}, alertWindow)
		notif.WithForexMacroWindow(time.Duration(cfg.Finnhub.ForexAlertWindowMinutes) * time.Minute)
		log.Info().Str("provider", calProvider).Msg("economic calendar enabled")
	} else {
		log.Info().Msg("economic calendar disabled (set FMP_API_KEY or FINNHUB_API_KEY)")
	}

	// ── 백테스팅 엔진 구성 ────────────────────────────────────────────
	btEngine := backtest.New(allRules, toEngineConfig(cfg.Rules), backtest.DefaultConfig())
	btRunner := backtest.NewRunner(db, btEngine)
	btRunner.WithAssetClassResolver(func(symbol string) models.AssetClass {
		return models.AssetClass(watchRuntime.Watchlist().AssetClass(symbol))
	})
	btRunner.WithVolumeQualityResolver(func(symbol string) models.VolumeQuality {
		if watchRuntime.Watchlist().AssetClass(symbol) != "forex" {
			return models.VolumeReal
		}
		settings, err := appconfig.LoadSettings("config/settings.yaml")
		if err != nil {
			return models.VolumeNone
		}
		provider := (appconfig.ForexConfig{Provider: settings.Forex.Provider, OANDA: appconfig.OANDAConfig{Token: settings.Forex.OANDA.Token}}).EffectiveProvider()
		if provider == "oanda" {
			return models.VolumeTick
		}
		return models.VolumeNone
	})

	// ── 일일 리포트 스케줄러 ─────────────────────────────────────────────────────────────────
	reporter := report.NewDailyReporter(db, notif, stockSymbols, log.Logger)
	sched := report.NewScheduler(reporter, cfg.DailyReport, log.Logger)
	go sched.Start(ctx)
	log.Info().
		Bool("enabled", cfg.DailyReport.Enabled).
		Str("time", cfg.DailyReport.Time).
		Msg("daily report scheduler registered")

	// ── HTTP API + 설정 UI 서버 ───────────────────────────────────────
	apiSrv := api.New("config", "web/dist")
	apiSrv.WithForexRuntime(watchRuntime.Reload, func() any {
		forexStatusMu.RLock()
		defer forexStatusMu.RUnlock()
		copy := make(map[string]any, len(forexState))
		for k, v := range forexState {
			copy[k] = v
		}
		return copy
	})
	apiSrv.WithWatchlistChanged(func(wl appconfig.WatchlistConfig) {
		profileHolder.SetWatchlist(wl)
		watchRuntime.Update(wl)
	})
	apiSrv.WithSettingsFile("config/settings.yaml")
	apiSrv.WithStartupSettings(cfg.StartupSettings)
	apiSrv.WithRemoteAccess(cfg.StartupSettings["REMOTE_ACCESS"] == "true")
	if origins := cfg.StartupSettings["REMOTE_ALLOWED_ORIGINS"]; origins != "" {
		apiSrv.WithAllowedOrigins(strings.Split(origins, ","))
	}
	if tsID, err := appconfig.ParseTailscaleIdentity(cfg.StartupSettings); err == nil && tsID.Enabled {
		apiSrv.WithTailscaleIdentity(tsID.AllowedLogins, tsID.ProxyAddrs)
		proxies := make([]string, len(tsID.ProxyAddrs))
		for i, p := range tsID.ProxyAddrs {
			proxies[i] = p.String()
		}
		log.Info().Int("allowed_logins", len(tsID.AllowedLogins)).Strs("trusted_proxies", proxies).Msg("Tailscale Serve identity authentication enabled")
	}
	apiSrv.WithCalendarDiagnostics(func() any { return calFetcher.Status() })
	apiSrv.WithDBPath(cfg.DBPath)
	apiSrv.WithChartStore(db)
	apiSrv.WithBacktestRunner(btRunner)
	apiSrv.WithPaperStore(db)
	apiSrv.WithReportScheduler(sched)
	apiSrv.WithAlertConfigHolder(alertHolder)
	apiSrv.WithAnnouncer(notif)
	apiSrv.WithPriceAlertStore(db)
	apiSrv.WithHub(wsHub)
	apiSrv.WithCalendarStore(db)
	apiSrv.WithDemoEngine(eng)
	apiSrv.WithSymbolProfiles(profileHolder)
	apiSrv.WithSignalTuningHolder(tuningHolder)
	apiSrv.WithOverrideStore(overrideStore)
	apiSrv.WithMessageTemplateStore(messageTemplateStore)
	validRules := make(map[string]struct{}, len(cfg.Rules.Rules))
	for _, r := range cfg.Rules.Rules {
		validRules[r.Name] = struct{}{}
	}
	apiSrv.WithValidRuleNames(validRules)
	apiSrv.WithExecutionHolder(execHolder, execPath)
	apiSrv.WithExecutionDispatcher(dispatcher)
	apiSrv.WithExecutionFeedback(feedbackIdem)
	apiSrv.WithExecutionDB(db.Conn())
	apiSrv.WithExecutionState(execState)
	apiSrv.WithMarkStore(markStore)
	apiSrv.WithAggregator(markAggregator)
	apiSrv.WithAlertDropStore(drops)

	// ── MCP 레지스트리 (로컬 LLM 통합) ────────────────────────────────────
	mcpReg := mcp.NewRegistry()
	watchSrc := watchRuntime
	mcpReg.Register(mcp.NewListWatchlist(watchSrc))
	mcpReg.Register(mcp.NewGetAnalysis(watchSrc, db))
	mcpReg.Register(mcp.NewGetSignalHistory(db))
	mcpReg.Register(mcp.NewGetOHLCV(db))
	mcpReg.Register(mcp.NewGetEconomicCalendar(db))
	mcpReg.Register(mcp.NewGetMyPerformance(markAggregator))
	apiSrv.WithMCPRegistry(mcpReg)
	log.Info().Int("tools", 6).Msg("MCP registry wired")

	// ── Ollama detector (opt-in local LLM status endpoint) ───────────────
	ollamaDet := ollama.NewDetector(cfg.Ollama.Host, cfg.Ollama.Model, ollama.DefaultRuntime())
	apiSrv.WithOllamaDetector(ollamaDet)
	apiSrv.WithOllamaPullRunner(ollama.DefaultPullRunner())
	apiSrv.WithOllamaStarter(ollama.DefaultStarter())
	if cwd, err := os.Getwd(); err == nil {
		apiSrv.WithOllamaRepoRoot(cwd)
	}
	// Tester is always wired (regardless of active LLM provider) so users
	// can verify connectivity before switching to Ollama as their provider.
	if cfg.Ollama.Host != "" && cfg.Ollama.Model != "" {
		apiSrv.WithOllamaTester(llm.NewOllamaProvider(cfg.Ollama.Host, cfg.Ollama.Model, 5*time.Second))
	}

	// ── Multi-analyst AI 분석 엔진 ────────────────────────────────────
	var llmProvider llm.Provider
	selectedProvider := cfg.LLMProvider
	if selectedProvider == "" {
		// Auto-select: key priority anthropic → openai → groq → gemini
		switch {
		case cfg.Anthropic.APIKey != "":
			selectedProvider = "anthropic"
		case cfg.OpenAI.APIKey != "":
			selectedProvider = "openai"
		case cfg.Groq.APIKey != "":
			selectedProvider = "groq"
		case cfg.Gemini.APIKey != "":
			selectedProvider = "gemini"
		}
	}
	switch selectedProvider {
	case "anthropic":
		if cfg.Anthropic.APIKey != "" {
			llmProvider = llm.NewAnthropicProvider(cfg.Anthropic.APIKey)
			log.Info().Msg("Multi-analyst AI: using Anthropic Claude Opus 4.6")
		}
	case "openai":
		if cfg.OpenAI.APIKey != "" {
			llmProvider = llm.NewOpenAIProvider(cfg.OpenAI.APIKey)
			log.Info().Msg("Multi-analyst AI: using OpenAI GPT-4o")
		}
	case "groq":
		if cfg.Groq.APIKey != "" {
			llmProvider = llm.NewGroqProvider(cfg.Groq.APIKey)
			log.Info().Msg("Multi-analyst AI: using Groq Llama 3.3 70B")
		}
	case "gemini":
		if cfg.Gemini.APIKey != "" {
			llmProvider = llm.NewGeminiProvider(cfg.Gemini.APIKey)
			log.Info().Msg("Multi-analyst AI: using Google Gemini 1.5 Flash")
		}
	case "ollama":
		if cfg.Ollama.Host != "" && cfg.Ollama.Model != "" {
			llmProvider = llm.NewOllamaProvider(cfg.Ollama.Host, cfg.Ollama.Model, cfg.Ollama.Timeout)
			log.Info().
				Str("host", cfg.Ollama.Host).
				Str("model", cfg.Ollama.Model).
				Msg("Multi-analyst AI: using Ollama (local)")
		}
	}
	aiProfiles, err := appconfig.NewAIProfileStore("config/ai_profiles.json")
	if err != nil {
		log.Fatal().Err(err).Msg("failed to load AI profiles")
	}
	if active, ok := aiProfiles.Active(); ok {
		connection, err := llm.NewConnection(active.Kind, active.BaseURL, active.Model, active.APIKey)
		if err != nil {
			log.Fatal().Err(err).Msg("invalid active AI profile")
		}
		llmProvider = connection
		selectedProvider = active.Kind
	}
	providerSwitch := llm.NewSwitch(llmProvider)
	if _, ok := aiProfiles.Active(); ok {
		interp.SetProvider(providerSwitch)
	}
	director := analyst.NewDirector(providerSwitch)
	apiSrv.WithFullStore(db)
	apiSrv.WithAnalystDirector(director)
	apiSrv.WithAISetup(aiProfiles, providerSwitch)
	apiSrv.WithAIActivated(func() { interp.SetProvider(providerSwitch) })
	if providerSwitch.Available() {
		log.Info().Str("provider", selectedProvider).Msg("Multi-analyst AI analysis enabled")
	} else {
		log.Info().Msg("Multi-analyst AI awaits a configured provider")
	}

	// ── Telegram 봇 명령어 수신 (/analysis SYMBOL) ────────────────────
	if cfg.Telegram.BotToken != "" && cfg.Telegram.ChatID != "" {
		analysisHandler := func(botCtx context.Context, symbol string) (string, error) {
			if !providerSwitch.Available() {
				return "", fmt.Errorf("AI provider is not configured")
			}
			bars, err := db.GetOHLCVAll(symbol, "1D")
			if err != nil || len(bars) == 0 {
				return "", fmt.Errorf("no data found: %s", symbol)
			}
			sum := history.New().Summarize(symbol, bars)
			input := analyst.AnalystInput{Symbol: symbol, HistorySummary: sum, Language: cfg.Language}
			if strings.ToUpper(symbol) != "SPY" {
				if spyBars, err := db.GetOHLCVAll("SPY", "1D"); err == nil && len(spyBars) > 0 {
					input.MacroContext = history.New().Summarize("SPY", spyBars)
				}
			}
			res := director.Analyze(botCtx, input)
			finalEmoji := map[string]string{"BULL": "🟢", "BEAR": "🔴", "SIDEWAYS": "🟡"}[res.Final]
			return fmt.Sprintf(
				"📊 <b>%s Analysis</b>\n\n%s <b>%s</b> | %s\n\n📈 %.1f%% / 📉 %.1f%% / ➡️ %.1f%%\n\n<i>%s</i>",
				res.Symbol, finalEmoji, res.Final, res.Confidence,
				res.BullPct, res.BearPct, res.SidewaysPct,
				res.AggregatorReason,
			), nil
		}
		tgBot := notifier.NewTelegramBot(cfg.Telegram.BotToken, cfg.Telegram.ChatID, analysisHandler, markStore)
		go tgBot.Start(ctx)
		log.Info().Msg("Telegram bot command listener enabled (/analysis SYMBOL)")
	}

	// 활성 데이터 소스 목록 전달 (상태탭 표시용)
	activeSources := []string{"Binance"}
	if cfg.Tiingo.APIKey != "" {
		activeSources = append(activeSources, "Tiingo")
		if len(cfg.EnabledIndexSymbols()) > 0 {
			activeSources = append(activeSources, "Yahoo Finance")
		}
	} else {
		activeSources = append(activeSources, "Yahoo Finance")
	}
	apiSrv.WithDataSources(activeSources)
	if cfg.APIToken != "" {
		apiSrv.WithAPIToken(cfg.APIToken)
	}
	httpAddr := cfg.ServerHost + ":" + cfg.ServerPort
	go func() {
		log.Info().Str("addr", httpAddr).Msg("HTTP API server starting")
		if err := http.ListenAndServe(httpAddr, apiSrv.Handler()); err != nil {
			log.Error().Err(err).Msg("HTTP API server stopped")
		}
	}()

	// ── 서버 시작 알림 ────────────────────────────────────────────────
	dataSource := "Yahoo Finance (fallback)"
	if cfg.Tiingo.APIKey != "" {
		dataSource = "Tiingo"
	}
	startupMsg := fmt.Sprintf(
		"🚀 <b>Chart Nagari Started</b>\n\n"+
			"📊 Symbols: <code>%s</code>\n"+
			"📋 Active rules: %d\n"+
			"🔌 Data: %s\n"+
			"🌐 API: :%s\n"+
			"⏰ %s UTC",
		strings.Join(allSymbols, ", "),
		len(allRules),
		dataSource,
		cfg.ServerPort,
		time.Now().UTC().Format("2006-01-02 15:04:05"),
	)
	go notif.Announce(context.Background(), startupMsg)

	// ── Graceful shutdown 대기 ────────────────────────────────────────
	<-ctx.Done()
	log.Info().Msg("shutdown signal received — cleaning up...")
	time.Sleep(500 * time.Millisecond)
	log.Info().Msg("Chart Nagari stopped")
}

// mcpWatchlistShim adapts *appconfig.Config to mcp.WatchlistSource.
type mcpWatchlistShim struct{ cfg *appconfig.Config }

func (s *mcpWatchlistShim) Watchlist() appconfig.WatchlistConfig { return s.cfg.Watchlist }

// toEngineConfig converts the app-level RulesConfig (list format from YAML)
// to the engine's map-based RuleConfig.
// Rule weight is read from params["strength"]; defaults to 1.0 if absent.
func toEngineConfig(rc appconfig.RulesConfig) engine.RuleConfig {
	rules := make(map[string]engine.RuleEntry, len(rc.Rules))
	for _, r := range rc.Rules {
		weight := 1.0
		if s, ok := r.Params["strength"].(float64); ok {
			weight = s
		}
		rules[r.Name] = engine.RuleEntry{
			Enabled:      r.Enabled,
			Timeframe:    "ALL",
			Weight:       weight,
			AssetClasses: r.AssetClasses,
		}
	}
	return engine.RuleConfig{Rules: rules}
}

// macroLookup adapts *storage.DB to notifier.MacroEventLookup, translating
// storage.EconomicEvent into the notifier's minimal MacroEvent view. This keeps
// the notifier package free of a hard dependency on storage.
type macroLookup struct{ db *storage.DB }

func (m macroLookup) ImminentHighImpact(window time.Duration) ([]notifier.MacroEvent, error) {
	events, err := m.db.GetImminentHighImpact(window)
	if err != nil {
		return nil, err
	}
	out := make([]notifier.MacroEvent, 0, len(events))
	for _, e := range events {
		out = append(out, notifier.MacroEvent{
			EventTime: e.EventTime,
			Country:   e.Country,
			Event:     e.Event,
		})
	}
	return out, nil
}
