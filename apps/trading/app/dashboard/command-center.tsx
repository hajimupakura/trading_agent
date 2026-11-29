"use client";

import {
  Activity,
  BarChart3,
  BrainCircuit,
  CircleDollarSign,
  Clock3,
  Crosshair,
  LogOut,
  RefreshCw,
  Send,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
  Zap,
  LineChart,
  Settings,
  Bell,
  Check,
  AlertTriangle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient as createBrowserClient } from "@/lib/supabase/client";
import type { Bar, CommandCenter, Contract, Underlying } from "@/lib/options/types";
import { TRADE_UNDERLYINGS, WATCH_UNDERLYINGS } from "@/lib/options/types";
import { logout } from "@/app/login/actions";
import Link from "next/link";

const money = (value: number | null | undefined, digits = 2) =>
  value == null || !Number.isFinite(value)
    ? "—"
    : value.toLocaleString("en-US", {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      });

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

interface PaperState {
  configured:boolean; mode:"paper"; error?:string;
  rules?:{maxTradeDebit:number;maxDailyLoss:number};
  account?:{ equity:string; buying_power:string; options_buying_power:string; status:string };
  positions?:unknown[]; orders?:unknown[];
}
interface ManagerState { online:boolean; control?:{auto_exits_enabled:boolean;kill_switch:boolean;auto_adopt_unmanaged?:boolean}; status?:{managed_positions:number;last_heartbeat:string}|null; brokerPositions?:Array<{symbol:string;quantity:number;managed:boolean;exitMode?:string|null}>; unmanagedPositions?:Array<{symbol:string;quantity:number;managed:boolean}>; error?:string;
  rh?:{ portfolio:{totalValue?:number;cash?:number;buyingPower?:number;optionsValue?:number}|null; portfolioAt:string|null; openPositions:Array<{ticker:string;entry:number;bid:number;exitMode:string}>; tradesToday:number; autonomy:boolean; maxTradesPerDay:number; maxTradeDebit:number } }
interface RobinhoodState {connected:boolean;executionReady?:boolean;error?:string}
interface AlertItem{id:string;severity:"info"|"success"|"warning"|"critical";title:string;body:string;read_at:string|null;created_at:string}
interface MorningCard{severity:string;title:string;body:string;created_at:string}
interface AlertState{alerts:AlertItem[];unread:number;morningCard?:MorningCard|null}
interface SignalFeedItem{kind:"traded"|"skipped";at:string;action:string;setup:string;ticker:string;quantity?:number;price:number;lastBid?:number|null;peakBid?:number|null;skipReason?:string;status?:string}
// O:SPX261120P07275000 -> "SPX 11/20 7275P"
const shortOcc=(ticker:string)=>{const match=/^([A-Z]+)(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(ticker.replace(/^O:/,""));return match?`${match[1].replace(/W$/,"")} ${Number(match[3])}/${Number(match[4])} ${Number(match[6])/1000}${match[5]}`:ticker.replace(/^O:/,"");};

export function CommandCenterView({ userEmail }: { userEmail:string | null }) {
  const [underlying, setUnderlying] = useState<Underlying>("SPX");
  const [data, setData] = useState<CommandCenter | null>(null);
  const [loading, setLoading] = useState(true);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [paper, setPaper] = useState<PaperState | null>(null);
  const [manager, setManager] = useState<ManagerState | null>(null);
  const [robinhood,setRobinhood]=useState<RobinhoodState|null>(null);
  const [alerts,setAlerts]=useState<AlertState>({alerts:[],unread:0});
  const [signalFeed,setSignalFeed]=useState<SignalFeedItem[]>([]);
  const [alertsOpen,setAlertsOpen]=useState(false);
  const [leaderboardSort,setLeaderboardSort]=useState<"rank"|"volume">("rank");
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [orderMessage, setOrderMessage] = useState<{ tone:"success"|"error"; text:string } | null>(null);
  const [contractQuery, setContractQuery] = useState("");
  // Leaderboard filters (user call, 2026-11-19): side, min volume, max ask, max DTE, strike band.
  const [filterSide, setFilterSide] = useState<"all"|"call"|"put">("all");
  const [filterMinVolume, setFilterMinVolume] = useState("");
  const [filterMaxAsk, setFilterMaxAsk] = useState("");
  const [filterMaxDte, setFilterMaxDte] = useState("");
  const [filterStrikeMin, setFilterStrikeMin] = useState("");
  const [filterStrikeMax, setFilterStrikeMax] = useState("");
  const [inspected, setInspected] = useState<Contract | null>(null);
  const [ticket, setTicket] = useState({ quantity:"1", limitPrice:"" });
  const [ticketBusy, setTicketBusy] = useState<"alpaca"|"robinhood"|null>(null);
  const [ticketMessage, setTicketMessage] = useState<{ tone:"success"|"error"; text:string } | null>(null);
  const [critique, setCritique] = useState<string | null>(null);
  const [critiqueBusy, setCritiqueBusy] = useState(false);
  const [futures, setFutures] = useState<{ rows:Array<{ label:string; product:string; ticker:string; price:number; changePct:number|null; prevSettle:number|null; source:string; asOf?:number }>; note:string|null; asOf:number } | null>(null);
  // Why the futures strip has no fresh data, if it doesn't (2026-11-29: a failed request used
  // to hide the strip, or leave old numbers up, with no word to the user).
  const [futuresError, setFuturesError] = useState<string | null>(null);
  const [livePrice, setLivePrice] = useState<{ symbol:string; price:number; at:number } | null>(null);
  type HorizonTab = 0|1|2|"1M"|"3M"|"6M"|"9M"|"1Y";
  const [selectedHorizon, setSelectedHorizon] = useState<HorizonTab>(0);
  // Numeric tabs are SESSIONS ahead, not calendar days: on a Friday the 1DTE tab shows
  // Monday's expiry (calendar dte 3 — the DTE column keeps the honest number so the
  // weekend theta stays visible). The session list is whatever the short chain carries.
  const sessionDtes = useMemo(() => [...new Set((data?.contracts ?? []).filter(contract => contract.dte <= 6).map(contract => contract.dte))].sort((a, b) => a - b), [data]);
  const horizonRange = (tab: HorizonTab): [number, number] => {
    if (typeof tab === "number") { const dte = sessionDtes[tab]; return dte == null ? [-1,-1] : [dte, dte]; }
    return tab === "1M" ? [7,59] : tab === "3M" ? [60,135] : tab === "6M" ? [136,225] : tab === "9M" ? [226,320] : [321,500];
  };
  const horizonLabel = (tab: HorizonTab) => typeof tab === "number" ? (sessionDtes[tab] != null && sessionDtes[tab] !== tab ? `${tab}DTE·${sessionDtes[tab]}d` : `${tab}DTE`) : tab;
  const horizonTabs: HorizonTab[] = [0,1,2,"1M","3M","6M","9M","1Y"];

  const refreshPaper = useCallback(async () => {
    const [paperResponse,managerResponse,alertResponse,robinhoodResponse,feedResponse] = await Promise.all([fetch("/api/paper-trading",{cache:"no-store"}),fetch("/api/position-manager",{cache:"no-store"}),fetch("/api/alerts",{cache:"no-store"}),fetch("/api/brokers/robinhood/status",{cache:"no-store"}),fetch("/api/signals/today",{cache:"no-store"})]);
    setPaper(await paperResponse.json()); setManager(await managerResponse.json());if(alertResponse.ok)setAlerts(await alertResponse.json());setRobinhood(await robinhoodResponse.json());if(feedResponse.ok)setSignalFeed((await feedResponse.json()).feed??[]);
  }, []);
  const markAlertsRead=useCallback(async(id?:string)=>{await fetch("/api/alerts",{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify(id?{id}:{all:true})});await refreshPaper();},[refreshPaper]);
  const setKillSwitch = useCallback(async (killSwitch:boolean) => {
    const response=await fetch("/api/position-manager",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({killSwitch})});
    const payload=await response.json(); if(!response.ok){setOrderMessage({tone:"error",text:payload.error??"Control update failed"});return;} setManager(payload);
  },[]);
  const setAutoAdopt = useCallback(async (autoAdopt:boolean) => {
    const response=await fetch("/api/position-manager",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({autoAdopt})});
    const payload=await response.json(); if(!response.ok){setOrderMessage({tone:"error",text:payload.error??"Control update failed"});return;} setManager(payload);
  },[]);
  const setExitMode = useCallback(async (symbol:string, mode:"burst"|"trend") => {
    const response=await fetch("/api/position-manager",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({exitMode:{symbol,mode}})});
    const payload=await response.json(); if(!response.ok){setOrderMessage({tone:"error",text:payload.error??"Control update failed"});return;} setManager(payload);
  },[]);

  // Transient-failure shield (display only): the API answers 200 with contracts:[] when the
  // upstream chain fetch hiccups (intermittent Alpaca 403s), which used to blank the whole
  // screen for a poll cycle. Hold the last good snapshot for up to 2 minutes instead — the
  // DATA NOTICE banner still names the upstream error, and a real outage outlives the hold
  // and then shows its honest empty state. Server-side trading logic never sees this.
  const lastGood = useRef<{ underlying: Underlying; data: CommandCenter } | null>(null);
  const staleHoldStart = useRef<number | null>(null);
  const refresh = useCallback(async () => {
    setLoading(true);
    setRequestError(null);
    try {
      const response = await fetch(`/api/command-center?underlying=${underlying}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`Market scan failed (${response.status})`);
      const fresh: CommandCenter = await response.json();
      if (fresh.contracts?.length) {
        staleHoldStart.current = null;
        lastGood.current = { underlying, data: fresh };
        setData(fresh);
        return;
      }
      const previous = lastGood.current?.underlying === underlying ? lastGood.current.data : null;
      staleHoldStart.current ??= Date.now();
      if (previous?.contracts.length && Date.now() - staleHoldStart.current < 120_000) {
        setData({ ...fresh, contracts: previous.contracts, market: fresh.market ?? previous.market, spotPrice: fresh.spotPrice ?? previous.spotPrice, signal: fresh.signal ?? previous.signal });
      } else {
        setData(fresh);
      }
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : "Market scan failed");
    } finally {
      setLoading(false);
    }
  }, [underlying]);

  useEffect(() => {
    staleHoldStart.current = null; // a symbol switch starts its own hold window
    void refresh();
    const timer = window.setInterval(refresh, 15_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => { void refreshPaper();const timer=window.setInterval(refreshPaper,10_000);return()=>window.clearInterval(timer); }, [refreshPaper]);

  // Live underlying price: Supabase Realtime pushes from the worker's IEX stream
  // (~1s cadence). SPX has no stock stream — its tab keeps the snapshot price.
  useEffect(() => {
    setLivePrice(null);
    if (underlying === "SPX") return;
    const supabase = createBrowserClient();
    const channel = supabase
      .channel(`live-quote-${underlying}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "live_quotes", filter: `symbol=eq.${underlying}` },
        payload => { const row = payload.new as { symbol?:string; price?:number }; if (row?.price) setLivePrice({ symbol:String(row.symbol), price:Number(row.price), at:Date.now() }); })
      .subscribe();
    return () => { void supabase.removeChannel(channel); };
  }, [underlying]);

  // Futures glimpse: overnight/weekend direction from ES/NQ/YM (delayed ~10 min).
  useEffect(() => {
    const load = async () => {
      try {
        const response = await fetch("/api/futures", { cache:"no-store" });
        if (response.ok) { setFutures(await response.json()); setFuturesError(null); return; }
        const body = await response.json().catch(() => null) as { error?:string } | null;
        setFuturesError(body?.error ?? `request failed (${response.status})`);
      } catch { setFuturesError("could not reach the server"); }
    };
    void load();
    const timer = window.setInterval(load, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const signal = data?.signal;
  const approveOrder = useCallback(async () => {
    if (!signal?.contract) return;
    setSubmitting(true); setOrderMessage(null);
    try {
      const response = await fetch("/api/paper-trading", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({ underlying, signalId:signal.id, contractTicker:signal.contract.ticker }) });
      const payload = await response.json();
      if (!response.ok) throw new Error([payload.error, ...(payload.reasons ?? [])].filter(Boolean).join(" · "));
      setOrderMessage({ tone:"success", text:`Paper order ${payload.order.status}: ${payload.order.symbol} at $${payload.order.limit_price}` });
      setApprovalOpen(false);
      await Promise.all([refresh(), refreshPaper()]);
    } catch (error) {
      setOrderMessage({ tone:"error", text:error instanceof Error ? error.message : "Paper order failed" });
    } finally { setSubmitting(false); }
  }, [signal, underlying, refresh, refreshPaper]);

  const inspect = useCallback((contract: Contract) => {
    setInspected(contract);
    setTicket({ quantity:"1", limitPrice: contract.midpoint > 0 ? contract.midpoint.toFixed(2) : contract.ask > 0 ? contract.ask.toFixed(2) : "" });
    setTicketMessage(null); setCritique(null); setCritiqueBusy(false);
  }, []);
  const critiqueInspected = useCallback(async () => {
    if (!inspected) return;
    setCritiqueBusy(true); setCritique(null);
    try {
      const quantity = Math.max(1, Math.floor(Number(ticket.quantity) || 1));
      const limitPrice = Number(ticket.limitPrice) > 0 ? Number(ticket.limitPrice) : inspected.midpoint;
      const response = await fetch("/api/ai/critique", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({
        underlying, ticker:inspected.ticker, side:inspected.side, strike:inspected.strike,
        expirationDate:inspected.expirationDate, dte:inspected.dte, quantity, limitPrice:Number(limitPrice.toFixed(2)),
      }) });
      const payload = await response.json();
      setCritique(response.ok ? payload.critique : `Critique unavailable: ${payload.error ?? response.status}`);
    } catch { setCritique("Critique unavailable — request failed."); }
    finally { setCritiqueBusy(false); }
  }, [inspected, ticket, underlying]);
  const executeInspected = useCallback(async (venue: "alpaca" | "robinhood") => {
    if (!inspected) return;
    setTicketBusy(venue); setTicketMessage(null);
    try {
      const quantity = Number(ticket.quantity); const limitPrice = Number(ticket.limitPrice);
      if (!Number.isFinite(quantity) || quantity < 1 || !Number.isFinite(limitPrice) || limitPrice <= 0) throw new Error("Enter a valid quantity and limit price");
      let response: Response;
      if (venue === "alpaca") {
        response = await fetch("/api/paper-trading", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({ underlying, contractTicker:inspected.ticker, manual:true, quantity, limitPrice }) });
      } else {
        const occ = inspected.ticker.replace(/^O:/, "");
        const root = occ.replace(/\d{6}[CP]\d{8}$/, "");
        response = await fetch("/api/brokers/robinhood/trade", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({
          chainSymbol:root, underlyingType:root === "SPX" || root === "SPXW" ? "index" : "equity",
          expirationDate:inspected.expirationDate, strike:inspected.strike, optionType:inspected.side,
          side:"buy", positionEffect:"open", quantity, limitPrice,
        }) });
      }
      const payload = await response.json();
      if (!response.ok) throw new Error([payload.error, ...(payload.reasons ?? [])].filter(Boolean).join(" · "));
      setTicketMessage({ tone:"success", text:`${venue === "alpaca" ? "Alpaca paper" : "Robinhood"} order submitted: BUY ${quantity} × ${inspected.ticker} @ $${limitPrice.toFixed(2)}` });
      await refreshPaper();
    } catch (error) {
      setTicketMessage({ tone:"error", text:error instanceof Error ? error.message : "Order failed" });
    } finally { setTicketBusy(null); }
  }, [inspected, ticket, underlying, refreshPaper]);
  const market = data?.market;
  const technicals = market?.technicals;
  const eligible = data?.contracts.filter((contract) => contract.eligible) ?? [];
  // CONVEX KICKER pick (mirrors the paper lane's second leg): the highest-delta
  // eligible contract at ask <= $2 — same side/expiry as the live signal pick when
  // one exists, else from the nearest expiry (both sides) as a standing read.
  const kicker = useMemo(() => {
    const primary = data?.signal?.contract ?? null;
    // Not from `eligible`: the quality screens structurally reject sub-$2 contracts
    // (spread-percent math); the kicker needs a two-sided market and volume, no more.
    const pool = (data?.contracts ?? []).filter(contract => contract.ask > 0 && contract.ask <= 2 && contract.bid > 0 && contract.volume >= 50 && contract.ticker !== primary?.ticker);
    // ALWAYS mirror the primary's side and expiry (the wing quota keeps both sides
    // stocked): a put primary with a call kicker read as two conflicting opinions
    // when neither box is directional in stand-aside. One pair, one side, always.
    const scoped = primary
      ? pool.filter(contract => contract.side === primary.side && contract.expirationDate === primary.expirationDate)
      : pool.length ? pool.filter(contract => contract.dte === Math.min(...pool.map(candidate => candidate.dte))) : [];
    return scoped.sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0))[0] ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);
  const [horizonLo, horizonHi] = horizonRange(selectedHorizon);
  const query = contractQuery.trim().toLowerCase();
  const selectedContracts = (data?.contracts.filter(contract => contract.dte >= horizonLo && contract.dte <= horizonHi) ?? [])
    .filter(contract => !query || `${contract.ticker} ${contract.strike} ${contract.side} ${contract.expirationDate}`.toLowerCase().includes(query))
    .filter(contract => filterSide === "all" || contract.side === filterSide)
    .filter(contract => !filterMinVolume || contract.volume >= Number(filterMinVolume))
    .filter(contract => !filterMaxAsk || contract.ask <= Number(filterMaxAsk))
    .filter(contract => !filterMaxDte || contract.dte <= Number(filterMaxDte))
    .filter(contract => !filterStrikeMin || contract.strike >= Number(filterStrikeMin))
    .filter(contract => !filterStrikeMax || contract.strike <= Number(filterStrikeMax))
    .sort((a, b) => leaderboardSort === "volume" ? b.volume - a.volume : 0); // "rank" keeps snapshot (ranked) order
  const actionTone = signal?.action === "enter_call" ? "call" : signal?.action === "enter_put" ? "put" : "wait";
  const actionLabel = signal?.action === "enter_call" ? "CALL SETUP" : signal?.action === "enter_put" ? "PUT SETUP" : "STAND ASIDE";
  const actionDescription = signal?.action === "enter_call"
    ? "Bullish confluence is complete: two SPY closes held above VWAP and the 15-minute range, EMA and VWAP slope rise, RSI/MACD and 1.2× relative volume confirm, the move is not overextended, and an eligible call exists. Review only—not a guaranteed winner or automatic entry."
    : signal?.action === "enter_put"
      ? "Bearish confluence is complete: two SPY closes held below VWAP and the 15-minute range, EMA and VWAP slope fall, RSI/MACD and 1.2× relative volume confirm, the move is not overextended, and an eligible put exists. Review only—not a guaranteed winner or automatic entry."
      : "No qualified entry currently exists. Price structure, momentum, or contract liquidity is incomplete, so the engine recommends waiting rather than opening a position.";
  const updated = data?.asOf ? new Date(data.asOf).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" }) : "Waiting for data";

  return (
    <div className="terminal-layout">
      <aside className="sidebar">
        <div className="brand-mark"><Zap size={17} fill="currentColor" /> VELOCITY</div>
        <div className="desk-label">OPTIONS DESK</div>
        <nav className="desk-nav" aria-label="Trading workspace">
          <Link className="nav-item active" href="/dashboard"><BarChart3 size={16} /> Command center</Link>
          <span className="nav-item"><Crosshair size={16} /> Setups <em>Live</em></span>
          <Link className="nav-item" href="/dashboard/robinhood"><CircleDollarSign size={16}/> Robinhood desk <em>Live</em></Link>
          <Link className="nav-item" href="/dashboard/replay"><Activity size={16} /> Replay lab <em>Ready</em></Link>
          <Link className="nav-item" href="/dashboard/analytics"><LineChart size={16} /> Analytics</Link>
          <Link className="nav-item" href="/dashboard/settings"><Settings size={16} /> Risk settings</Link>
          <span className="nav-item"><BrainCircuit size={16} /> AI review <small>Soon</small></span>
        </nav>
          <div className="sidebar-note">
            <ShieldCheck size={17} />
          <div><strong>Alpaca paper</strong><span>{paper?.configured ? "Approval required" : "Connection unavailable"}</span></div>
          </div>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <div>
            <p className="eyebrow">INTRADAY OPTIONS INTELLIGENCE</p>
            <h1>0–2 DTE Command Center</h1>
          </div>
          <div className="topbar-actions"><div className="market-status"><span className="live-dot" /> LIVE DATA <b>{updated}</b></div><div className="alert-menu"><button className={`alert-button ${alerts.unread?"has-alerts":""}`} onClick={()=>setAlertsOpen(open=>!open)} title="Trading alerts"><Bell size={15}/>{alerts.unread?<b>{alerts.unread}</b>:null}</button>{alertsOpen?<div className="alert-popover"><div className="alert-popover-head"><strong>TRADING ALERTS</strong><span style={{display:"inline-flex",gap:10,alignItems:"center"}}>{alerts.unread?<button onClick={()=>void markAlertsRead()}><Check size={12}/> Mark all read</button>:null}<button onClick={()=>setAlertsOpen(false)} title="Close" aria-label="Close alerts" style={{fontSize:14,lineHeight:1}}>✕</button></span></div>{alerts.alerts.length?<div className="alert-list">{alerts.alerts.slice(0,8).map(alert=><button key={alert.id} className={`${alert.severity} ${alert.read_at?"read":""}`} onClick={()=>!alert.read_at&&void markAlertsRead(alert.id)}><i>{alert.severity==="critical"?<AlertTriangle size={13}/>:<Bell size={12}/>}</i><span><strong>{alert.title}</strong><small>{alert.body}</small><em>{new Date(alert.created_at).toLocaleTimeString("en-US",{hour:"numeric",minute:"2-digit"})}</em></span></button>)}</div>:<p>No trading alerts yet.</p>}</div>:null}</div><form action={logout}><button className="logout-button" title={`Sign out${userEmail ? ` ${userEmail}` : ""}`}><LogOut size={14}/> Sign out</button></form></div>
        </header>

        {alerts.morningCard ? <section className={`morning-card-strip ${alerts.morningCard.severity === "warning" ? "qualifies" : "stand-down"}`}>
          <strong>{alerts.morningCard.title}</strong>
          <p>{alerts.morningCard.body}</p>
          <em>{new Date(alerts.morningCard.created_at).toLocaleTimeString("en-US",{hour:"numeric",minute:"2-digit"})} ET</em>
        </section> : null}

        {signalFeed.length ? <section className="signal-feed">
          <header><strong>SIGNAL FEED</strong><span>history of today&apos;s fires — a live entry shows on the Trade Decision card (and pings Telegram)</span></header>
          <div className="signal-feed-rows">
            {signalFeed.map(item=>{
              const pct=(value:number|null|undefined)=>item.kind==="skipped"&&value!=null&&item.price>0?`${value>=item.price?"+":"−"}${Math.abs((value/item.price-1)*100).toFixed(0)}%`:null;
              const live=Date.now()-new Date(item.at).getTime()<3*60_000; // feed re-polls every 10s, so the badge ages off on its own
              return <div key={`${item.kind}-${item.at}-${item.ticker}`} className={`signal-feed-row ${item.kind}`}>
                <em>{new Date(item.at).toLocaleTimeString("en-US",{hour:"numeric",minute:"2-digit"})}</em>
                {live?<b className="feed-live">LIVE</b>:null}
                <b className={item.action==="enter_put"?"put":"call"}>{item.action==="enter_put"?"PUT":"CALL"}</b>
                <span className="feed-setup">{item.setup.replaceAll("_"," ")}</span>
                <span className="feed-contract">{shortOcc(item.ticker)} @ ${item.price.toFixed(2)}</span>
                {item.kind==="traded"
                  ? <span className="feed-status traded">TRADED {item.quantity ?? 1}×{item.status && !["filled","new","accepted"].includes(item.status)?` · ${item.status}`:""}</span>
                  : <span className="feed-status skipped" title={item.skipReason}>SKIPPED — {item.skipReason}{pct(item.lastBid)?<i> now {pct(item.lastBid)} · peak {pct(item.peakBid)}</i>:null}</span>}
              </div>;
            })}
          </div>
        </section> : null}

        <main className="dashboard">
          <section className="control-strip">
            <div className="symbol-switch" aria-label="Select underlying">
              {([...TRADE_UNDERLYINGS, ...WATCH_UNDERLYINGS] as Underlying[]).map((symbol) => (
                <button key={symbol} className={underlying === symbol ? "selected" : ""} onClick={() => setUnderlying(symbol)}>{symbol}</button>
              ))}
            </div>
            <div className="instrument-copy">
              <strong>{underlying === "SPX" ? "S&P 500 Index Options" : underlying === "SPY" ? "SPDR S&P 500 ETF Options" : `${underlying} Equity Options`}</strong>
              <span>{underlying === "SPX" ? "Cash-settled · confirm SPXW series" : underlying === "SPY" ? "Physically settled · American style" : "Monitor only · snapshot refreshes every ~5 minutes"}</span>
            </div>
            <button className="refresh-button" onClick={() => void refresh()} disabled={loading}>
              <RefreshCw size={15} className={loading ? "spin" : ""} /> {loading ? "Scanning" : "Refresh scan"}
            </button>
          </section>

          {futures?.rows.length ? (
            <section className="paper-strip" title={futures.note ?? "Front-month futures — quotes are ~10 minutes delayed"}>
              {futures.rows.map(row => (
                <div key={row.product}>
                  <span>{row.label.toUpperCase()} FUTURES</span>
                  <strong style={{ color: (row.changePct ?? 0) >= 0 ? "var(--positive, #22c55e)" : "var(--negative, #ef4444)" }}>
                    {row.price.toLocaleString("en-US", { maximumFractionDigits: 2 })}
                    {row.prevSettle != null ? ` ${row.price >= row.prevSettle ? "▲" : "▼"} $${Math.abs(row.price - row.prevSettle).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : ""}
                    {row.changePct != null ? ` (${row.changePct >= 0 ? "+" : "−"}${Math.abs(row.changePct).toFixed(2)}%)` : ""}
                  </strong>
                </div>
              ))}
              {(() => {
                // The time of the newest QUOTE, not of our request: at the 6 PM reopen the feed
                // (about 10 minutes delayed) still shows the prior close for the first minutes.
                const quoteAt = Math.max(0, ...futures.rows.map(row => row.asOf ?? 0)) || futures.asOf;
                const ageMin = (Date.now() - quoteAt) / 60_000;
                const when = new Date(quoteAt).toLocaleString("en-US", ageMin > 12 * 60 ? { weekday:"short", hour:"numeric", minute:"2-digit" } : { hour:"numeric", minute:"2-digit" });
                return (
                  <div>
                    <span>QUOTES AS OF</span>
                    <strong>{when} · {futuresError ? `refresh failing (${futuresError})` : ageMin > 25 ? "no newer quote — market closed or feed stalled" : "about 10 min delayed"}</strong>
                  </div>
                );
              })()}
            </section>
          ) : futuresError ? (
            <section className="paper-strip" title="Front-month futures — quotes are ~10 minutes delayed">
              <div><span>FUTURES</span><strong>Data unavailable — {futuresError}. Retrying every minute.</strong></div>
            </section>
          ) : null}

          {(requestError || data?.errors.length) ? (
            <div className="system-alert"><span>DATA NOTICE</span>{requestError ?? data?.errors.join(" · ")}</div>
          ) : null}
          {orderMessage ? <div className={`order-message ${orderMessage.tone}`}>{orderMessage.text}</div> : null}

          <section className="paper-strip">
            <div><span>PAPER EQUITY</span><strong>${money(Number(paper?.account?.equity))}</strong></div>
            <div><span>DAILY LOSS LIMIT</span><strong>${money(paper?.rules?.maxDailyLoss,0)}</strong></div>
            <div><span>MAX CONTRACT DEBIT</span><strong>${money(paper?.rules?.maxTradeDebit,0)}</strong></div>
            <div><span>OPEN POSITIONS / ORDERS</span><strong>{paper?.positions?.length ?? 0} / {paper?.orders?.length ?? 0}</strong></div>
            <div className={`connection-state ${paper?.configured ? "connected" : ""}`}><i/><span>{paper?.configured ? "ALPACA PAPER CONNECTED" : paper?.error ?? "CONNECTING"}</span></div>
            <div className={`connection-state robinhood-state ${robinhood?.connected ? "connected" : ""}`}><i/><span>{robinhood?.connected?<Link href="/dashboard/robinhood">{robinhood.executionReady?"ROBINHOOD · TRADE DESK":"ROBINHOOD CONNECTED"}</Link>:<a href="/api/brokers/robinhood/connect">CONNECT ROBINHOOD</a>}</span></div>
          </section>
          {manager?.rh?.portfolio ? (
            <section className="paper-strip" title="Robinhood agentic account — synced by the worker every few seconds">
              <div><span>REAL EQUITY · ROBINHOOD</span><strong>${money(Number(manager.rh.portfolio.totalValue ?? 0))}</strong></div>
              <div><span>BUYING POWER</span><strong>${money(Number(manager.rh.portfolio.buyingPower ?? 0))}</strong></div>
              <div><span>REAL TRADES TODAY</span><strong>{manager.rh.tradesToday} / {manager.rh.maxTradesPerDay}</strong></div>
              <div><span>OPEN REAL POSITIONS</span><strong>{manager.rh.openPositions.length ? manager.rh.openPositions.map((position:{ticker:string;entry:number;bid:number})=>`${position.ticker.replace(/^([A-Z]+)\d{6}([CP])(\d{5})\d{3}$/,"$1 $2$3")} ${position.entry>0?`${(((position.bid||position.entry)/position.entry-1)*100).toFixed(0)}%`:""}`).join(" · ") : "none"}</strong></div>
              <div className={`connection-state ${manager.rh.autonomy ? "connected" : ""}`}><i/><span>{manager.rh.autonomy ? `AUTONOMOUS · $${money(manager.rh.maxTradeDebit,0)}/TRADE` : "ONE-TAP MODE (autonomy off)"}</span></div>
            </section>
          ) : null}
          <section className={`manager-strip ${manager?.online && !manager.control?.kill_switch && !manager.unmanagedPositions?.length ? "active":""}`}><div><span>AUTO EXIT MANAGER</span><strong>{manager?.control?.kill_switch?"ENTRIES HALTED · EXITS ACTIVE":manager?.unmanagedPositions?.length?`${manager.unmanagedPositions.length} UNPROTECTED POSITION${manager.unmanagedPositions.length===1?"":"S"}`:manager?.online?"ONLINE · PAPER":"OFFLINE"}</strong><small>{manager?.status?.managed_positions??0} managed · {manager?.brokerPositions?.length??0} at Alpaca{manager?.unmanagedPositions?.length?` · ${manager.unmanagedPositions.map(position=>`${position.quantity}× ${position.symbol}`).join(", ")} must be managed in Alpaca`:""}</small></div><button className="refresh-button" title="When ON, positions opened outside the app (directly in Alpaca) are adopted at their average fill and protected by the standard stop/trail/time exits. When OFF, outside positions are only flagged." onClick={()=>void setAutoAdopt(!(manager?.control?.auto_adopt_unmanaged!==false))}>Auto-adopt: {manager?.control?.auto_adopt_unmanaged!==false?"ON":"OFF"}</button>{(manager?.brokerPositions??[]).filter(position=>position.managed).map(position=>{const trend=position.exitMode==="trend";return <button key={position.symbol} className="refresh-button" title={trend?"RIDE mode (max convexity): only the 50% disaster floor sells automatically — no trailing stop, no time exits. Click to restore full automatic exits.":"Full automatic exits (stop / trail / time rules). Click to switch this position to RIDE mode for multi-day convexity swings: only a 50% disaster floor, everything else manual."} onClick={()=>void setExitMode(position.symbol,trend?"burst":"trend")}>{position.symbol.replace(/^([A-Z]+)\d{6}([CP])(\d{5})\d{3}$/,"$1 $2$3")}: {trend?"RIDE":"AUTO"}</button>;})}<button className={manager?.control?.kill_switch?"resume-manager":"kill-manager"} onClick={()=>void setKillSwitch(!manager?.control?.kill_switch)}>{manager?.control?.kill_switch?"Resume entries":"Emergency stop entries"}</button></section>

          <section className="market-grid">
            <MarketCard label={`${underlying} LAST${livePrice && livePrice.symbol === underlying && Date.now() - livePrice.at < 15_000 ? " · LIVE" : ""}`} value={`$${money(livePrice && livePrice.symbol === underlying && Date.now() - livePrice.at < 15_000 ? livePrice.price : market?.displayPrice??data?.spotPrice)}`} detail={market?`${market.regime} regime`:data?.spotPrice?"Live option-chain snapshot · chart bars unavailable":"Waiting for price"} icon={market?.regime === "downtrend" ? <TrendingDown /> : <TrendingUp />} tone={market?.regime === "downtrend" ? "negative" : "positive"} />
            <MarketCard label={market?.referenceLabel ?? (underlying === "SPX" ? "SESSION MEAN" : "VWAP")} value={`$${money(market?.referencePrice)}`} detail={market && market.price >= market.referencePrice ? "Price above reference" : "Price below reference"} icon={<Crosshair />} />
            <MarketCard label="OPENING RANGE" value={`${money(market?.openingRangeLow)} – ${money(market?.openingRangeHigh)}`} detail={market ? `${money(market.openingRangeHigh - market.openingRangeLow)} pts wide` : "Waiting"} icon={<BarChart3 />} />
            <MarketCard label="ELIGIBLE CONTRACTS" value={eligible.length.toString()} detail={`${data?.contracts.length ?? 0} contracts scanned`} icon={<CircleDollarSign />} />
          </section>

          <section className="decision-grid">
            <article className={`signal-card ${actionTone}`}>
              <div className="card-heading"><span>TRADE DECISION</span><span className="engine-tag">RULE ENGINE</span></div>
              <div className="signal-main">
                <div>
                  <p className="signal-kicker">CURRENT READ</p>
                  <div className="decision-help" tabIndex={0} aria-describedby="decision-tooltip"><h2>{actionLabel}</h2><span className="hover-tooltip" id="decision-tooltip" role="tooltip">{actionDescription}</span></div>
                  <p className="signal-subtitle">{signal?.setup === "opening_range" ? "Opening-range continuation" : signal?.setup === "trend_continuation" ? "Trend-day continuation" : signal?.setup === "scalp_reclaim" ? "Scalp: VWAP reclaim (30-min envelope)" : "No qualified setup yet"}</p>
                </div>
                <Confidence score={signal?.confidence ?? 0} />
              </div>
              <div className="reason-list">
                {signal?.reasons.length ? signal.reasons.map((reason) => <div key={reason}><span>✓</span>{reason}</div>) : <div><span>·</span>Waiting for complete market context</div>}
              </div>
              <div className="invalidation"><strong>INVALIDATION</strong><span>{signal?.invalidation ?? "No trade is active"}</span></div>
            </article>

            <article className={`contract-card ${signal?.contract && !signal.action.startsWith("enter_") ? "instrument-only" : ""}`}>
              <div className="card-heading"><span>BEST EXECUTABLE CONTRACT</span><span className="price-cap">ASK ≤ ${underlying === "SPX" ? "80.00" : "8.00"}</span></div>
              {signal?.contract && !signal.action.startsWith("enter_") ? <div className="instrument-note">INSTRUMENT ONLY — the rule engine says stand aside. This is the best-ranked contract if you have your own thesis, not a recommendation to trade.</div> : null}
              {signal?.contract ? <><ContractSpotlight contract={signal.contract} />
                <button className="approve-button" disabled={underlying !== "SPY" || !signal.action.startsWith("enter_") || !paper?.configured || submitting} onClick={() => { setOrderMessage(null); setApprovalOpen(true); }}><Send size={14}/>{underlying === "SPX" ? "SPX analysis only" : underlying !== "SPY" ? "Monitor only" : signal.action.startsWith("enter_") ? "Review paper order" : "Waiting for entry signal"}</button>
              </> : (
                <div className="empty-contract"><Clock3 size={26} /><strong>No contract selected</strong><span>The scanner is waiting for directional confirmation and executable liquidity.</span></div>
              )}
              {kicker ? <div className="kicker-pick">
                <div className="card-heading"><span>CONVEX KICKER</span><span className="price-cap">ASK ≤ $2.00</span></div>
                <ContractSpotlight contract={kicker} />
              </div> : null}
            </article>
          </section>

          <section className="analysis-grid">
            <article className="chart-card">
              <div className="section-heading"><div><span>PRICE ACTION · {underlying === "SPX" ? "INDEX DATA · CHAIN-SAMPLED FALLBACK" : "ALPACA IEX"}</span><strong>{underlying} · 1 MINUTE</strong></div><div className="chart-legend"><i /> Price <i className="reference" /> {market?.referenceLabel ?? "Reference"}</div></div>
              <PriceChart bars={market?.bars ?? []} reference={market?.referencePrice ?? null} />
            </article>
            <article className="technicals-card">
              <div className="section-heading"><div><span>CONFLUENCE MATRIX</span><strong>9 FACTOR CHECK</strong></div></div>
              <div className="technical-list">
                <Technical label="EMA 8 / 21" value={`${money(technicals?.ema8)} / ${money(technicals?.ema21)}`} state={technicals && technicals.ema8 > technicals.ema21 ? "bull" : "bear"} />
                <Technical label="RSI 14" value={money(technicals?.rsi14, 1)} state={technicals?.rsi14 && technicals.rsi14 > 55 ? "bull" : technicals?.rsi14 && technicals.rsi14 < 45 ? "bear" : "neutral"} />
                <Technical label="MACD / Signal" value={`${money(technicals?.macd, 3)} / ${money(technicals?.macdSignal, 3)}`} state={technicals?.macd && technicals.macdSignal && technicals.macd > technicals.macdSignal ? "bull" : "bear"} />
                <Technical label="ATR 14" value={money(technicals?.atr14)} state="neutral" />
                <Technical label="Breakout" value={`${money(technicals?.breakoutAtr)} ATR`} state={technicals?.breakoutAtr && technicals.breakoutAtr > 0 ? "bull" : "neutral"} />
                <Technical label="Bollinger position" value={`${money(technicals?.bollingerPosition)}σ`} state="neutral" />
                <Technical label="Candle shape" value={technicals?.candlePattern.replace("_", " ") ?? "—"} state={technicals?.candlePattern.includes("bullish") || technicals?.candlePattern === "hammer" ? "bull" : technicals?.candlePattern === "none" ? "neutral" : "bear"} />
                <Technical label="Volume" value={technicals?.volumeConfirmation == null ? "N/A" : technicals.volumeConfirmation ? "Confirmed" : "Unconfirmed"} state={technicals?.volumeConfirmation ? "bull" : "neutral"} />
                <Technical label="VWAP slope · 5m" value={money(technicals?.vwapSlope, 3)} state={technicals?.vwapSlope == null ? "neutral" : technicals.vwapSlope > 0 ? "bull" : "bear"} />
              </div>
            </article>
          </section>

          <section className="contracts-card">
            <div className="section-heading table-heading"><div><span>LIQUIDITY LEADERBOARD</span><strong>HIGHEST-RANKED {horizonLabel(selectedHorizon)} CONTRACTS</strong></div><div className="table-tools"><input className="contract-search" placeholder="Search strike, C/P, expiry…" value={contractQuery} onChange={event => setContractQuery(event.target.value)} aria-label="Search contracts"/><p>Click a row to inspect &amp; trade</p></div></div>
            <div className="filter-bar" aria-label="Filter contracts">
              <div className="filter-seg" role="group" aria-label="Side">
                {(["all","call","put"] as const).map(side => <button key={side} className={filterSide === side ? "selected" : ""} onClick={() => setFilterSide(side)}>{side.toUpperCase()}</button>)}
              </div>
              <label>Vol ≥<input inputMode="numeric" placeholder="0" value={filterMinVolume} onChange={event => setFilterMinVolume(event.target.value.replace(/[^0-9]/g,""))}/></label>
              <label>Ask ≤ $<input inputMode="decimal" placeholder="any" value={filterMaxAsk} onChange={event => setFilterMaxAsk(event.target.value.replace(/[^0-9.]/g,""))}/></label>
              <label>DTE ≤<input inputMode="numeric" placeholder="any" value={filterMaxDte} onChange={event => setFilterMaxDte(event.target.value.replace(/[^0-9]/g,""))}/></label>
              <label>Strike<input inputMode="decimal" placeholder="min" value={filterStrikeMin} onChange={event => setFilterStrikeMin(event.target.value.replace(/[^0-9.]/g,""))}/>–<input inputMode="decimal" placeholder="max" value={filterStrikeMax} onChange={event => setFilterStrikeMax(event.target.value.replace(/[^0-9.]/g,""))}/></label>
              {(filterSide !== "all" || filterMinVolume || filterMaxAsk || filterMaxDte || filterStrikeMin || filterStrikeMax) ? <button className="filter-clear" onClick={() => { setFilterSide("all"); setFilterMinVolume(""); setFilterMaxAsk(""); setFilterMaxDte(""); setFilterStrikeMin(""); setFilterStrikeMax(""); }}>Clear</button> : null}
            </div>
            <div className="dte-tabs" role="tablist" aria-label="Filter contracts by expiration horizon">{horizonTabs.map(tab => { const [lo,hi] = horizonRange(tab); const count = data?.contracts.filter(contract => contract.dte >= lo && contract.dte <= hi).length ?? 0; return <button key={String(tab)} role="tab" aria-selected={selectedHorizon === tab} className={selectedHorizon === tab ? "selected":""} onClick={()=>setSelectedHorizon(tab)}>{horizonLabel(tab)} <span>{count}</span></button>; })}</div>
            <div className="table-wrap"><table>
              <thead><tr>{["Rank", "Contract", "DTE", "Type", "Strike", "Bid / Ask", "Max debit", "Spread", "Volume", "OI", "Vol / OI", "Delta", "IV"].map((label) => {
                const sortKey = label === "Rank" ? "rank" as const : label === "Volume" ? "volume" as const : null;
                return <th key={label}
                  className={sortKey ? `sortable ${leaderboardSort === sortKey ? "sorted" : ""}` : undefined}
                  onClick={sortKey ? () => setLeaderboardSort(sortKey) : undefined}
                  title={sortKey ? `Sort by ${label.toLowerCase()}` : undefined}>
                  {label}{sortKey && leaderboardSort === sortKey ? " ▼" : ""}
                </th>;
              })}</tr></thead>
              <tbody>{selectedContracts.length ? selectedContracts.map((contract, index) => <ContractRow key={contract.ticker} contract={contract} rank={index + 1} onSelect={inspect} />) : <tr><td className="empty-dte" colSpan={13}>No {horizonLabel(selectedHorizon)} contracts {query ? "match the search" : "returned in this scan"}.{!query && typeof selectedHorizon === "number" && selectedHorizon > 0 ? " Numeric tabs are sessions ahead (on Fridays, 1DTE = Monday); this session hasn't been returned by the scan yet." : ""}</td></tr>}</tbody>
            </table></div>
          </section>

          <footer className="risk-footer"><ShieldCheck size={15} /> Paper trading only. Every entry requires explicit approval and can lose 100% of its premium.</footer>
        </main>
      </div>
      {approvalOpen && signal?.contract ? <div className="approval-backdrop" role="presentation" onMouseDown={() => !submitting && setApprovalOpen(false)}><section className="approval-modal" role="dialog" aria-modal="true" aria-labelledby="approval-title" onMouseDown={event => event.stopPropagation()}>
        <div className="approval-icon"><ShieldCheck size={21}/></div><p className="eyebrow">ALPACA PAPER · BUY TO OPEN</p><h2 id="approval-title">Approve one contract?</h2>
        <div className="approval-symbol"><strong>{signal.contract.ticker}</strong><span>{signal.contract.side.toUpperCase()} · {signal.contract.dte} DTE · {signal.contract.strike} strike</span></div>
        <div className="approval-grid"><div><span>LIMIT PRICE</span><strong>${money(signal.contract.ask)}</strong></div><div><span>MAXIMUM DEBIT</span><strong>${money(signal.contract.ask * 100, 0)}</strong></div><div><span>PLANNED 30% STOP</span><strong>≈ ${money(signal.contract.ask * 30, 0)}</strong></div><div><span>QUANTITY</span><strong>1</strong></div></div>
        <p className="approval-warning">The server will rescan the market, size the order from your risk-per-trade setting, and re-check the 1% debit limit, your configured daily-loss limit, trading window, open positions and duplicate orders before submission. The Railway manager handles exits only when it is online and enabled; otherwise close the position manually in Alpaca.</p>
        {orderMessage?.tone === "error" ? <div className="auth-alert error">{orderMessage.text}</div> : null}
        <div className="approval-actions"><button className="cancel-button" onClick={() => setApprovalOpen(false)} disabled={submitting}>Cancel</button><button className="confirm-button" onClick={() => void approveOrder()} disabled={submitting}>{submitting ? "Checking risk…" : "Approve paper order"}</button></div>
      </section></div> : null}
      {inspected ? <div className="approval-backdrop" role="presentation" onMouseDown={() => !ticketBusy && setInspected(null)}><section className="approval-modal contract-inspect" role="dialog" aria-modal="true" aria-labelledby="inspect-title" onMouseDown={event => event.stopPropagation()}>
        <p className="eyebrow">CONTRACT DETAIL · {inspected.dte}DTE</p>
        <h2 id="inspect-title" className="mono">{inspected.ticker}</h2>
        <div className="inspect-grid">
          <div><span>Side</span><strong className={inspected.side}>{inspected.side.toUpperCase()}</strong></div>
          <div><span>Strike</span><strong>${money(inspected.strike)}</strong></div>
          <div><span>Expires</span><strong>{inspected.expirationDate}</strong></div>
          <div><span>Bid / Ask</span><strong>${money(inspected.bid)} / ${money(inspected.ask)}</strong></div>
          <div><span>Midpoint</span><strong>${money(inspected.midpoint)}</strong></div>
          <div><span>Spread</span><strong>{money(inspected.spreadPct, 1)}%</strong></div>
          <div><span>Volume</span><strong>{inspected.volume.toLocaleString()}</strong></div>
          <div><span>Open interest</span><strong>{inspected.openInterest.toLocaleString()}</strong></div>
          <div><span>IV</span><strong>{inspected.impliedVolatility == null ? "—" : `${money(inspected.impliedVolatility * 100, 1)}%`}</strong></div>
          <div><span>Delta</span><strong>{money(inspected.delta)}</strong></div>
          <div><span>Theta</span><strong>{money(inspected.theta)}</strong></div>
          <div><span>Liquidity</span><strong>{inspected.liquidityScore}/100</strong></div>
        </div>
        {inspected.rejectionReasons.length ? <p className="approval-warning">Screened out for execution: {inspected.rejectionReasons.join(" · ")}. Manual orders bypass the scanner screens but not the risk caps.</p> : null}
        <div className="inspect-grid ticket-grid">
          <div><span>Contracts</span><input type="number" min="1" max="10" value={ticket.quantity} onChange={event => setTicket(current => ({ ...current, quantity:event.target.value }))}/></div>
          <div><span>Limit price</span><input type="number" step="0.01" value={ticket.limitPrice} onChange={event => setTicket(current => ({ ...current, limitPrice:event.target.value }))}/></div>
          <div><span>Total debit</span><strong>${Number.isFinite(Number(ticket.quantity) * Number(ticket.limitPrice) * 100) ? (Number(ticket.quantity) * Number(ticket.limitPrice) * 100).toFixed(0) : "—"}</strong></div>
        </div>
        {ticketMessage ? <p className={`order-message ${ticketMessage.tone}`}>{ticketMessage.text}</p> : null}
        <div className="approval-actions" style={{ marginBottom: 8 }}>
          <button className="cancel-button" disabled={critiqueBusy} onClick={() => void critiqueInspected()} title="LLM devil's advocate — advisory only; risk gates still decide">{critiqueBusy ? "Thinking…" : "AI critique (devil's advocate)"}</button>
        </div>
        {critique ? <p className="decision-help" style={{ whiteSpace: "pre-wrap", borderLeft: "2px solid var(--accent, #888)", paddingLeft: 10 }}>{critique}</p> : null}
        <div className="approval-actions">
          <button className="approve-button" disabled={ticketBusy != null || underlying === "SPX"} onClick={() => void executeInspected("alpaca")} title={underlying === "SPX" ? "Alpaca cannot execute SPX index options" : "Paper trade on Alpaca"}><Send size={14}/> {ticketBusy === "alpaca" ? "Submitting…" : underlying === "SPX" ? "Alpaca: SPX N/A" : "Buy on Alpaca (paper)"}</button>
          <button className="approve-button robinhood-execute" disabled={ticketBusy != null || !robinhood?.connected} onClick={() => void executeInspected("robinhood")} title={robinhood?.connected ? "Real order in the Robinhood agentic account" : "Connect Robinhood first"}><Send size={14}/> {ticketBusy === "robinhood" ? "Submitting…" : "Buy on Robinhood (real)"}</button>
          <button className="cancel-button" onClick={() => setInspected(null)} disabled={ticketBusy != null}>Close</button>
        </div>
        <p className="decision-help">Alpaca paper entries are exit-managed automatically. Robinhood real orders go to the agentic account and are exit-managed by the worker (stop and trailing rules; long-dated contracts skip the intraday time exits).</p>
      </section></div> : null}
    </div>
  );
}

function MarketCard({ label, value, detail, icon, tone = "" }: { label: string; value: string; detail: string; icon: React.ReactNode; tone?: string }) {
  return <article className={`market-card ${tone}`}><div className="market-card-top"><span>{label}</span>{icon}</div><strong>{value}</strong><p>{detail}</p></article>;
}

function Confidence({ score }: { score: number }) {
  return <div className="confidence-help" tabIndex={0} aria-describedby="confidence-tooltip"><div className="confidence" style={{ "--score": `${score * 3.6}deg` } as React.CSSProperties}><div><strong>{score}</strong><span>CONFIDENCE</span></div></div><span className="hover-tooltip confidence-tooltip" id="confidence-tooltip" role="tooltip">This score measures chart confluence and the selected contract&apos;s relative liquidity. It is not a probability of profit or an AI forecast.</span></div>;
}

function ContractSpotlight({ contract }: { contract: Contract }) {
  return <div className="contract-spotlight"><div className="contract-symbol"><span className={contract.side}>{contract.side.toUpperCase()}</span><strong>{contract.ticker}</strong><p>{contract.expirationDate} · {contract.dte} DTE · {money(contract.strike)} strike</p></div><div className="contract-price"><span>MAX DEBIT</span><strong>${money(contract.ask * 100, 0)}</strong><p>${money(contract.bid)} bid / ${money(contract.ask)} ask</p></div><div className="contract-stats"><div><span>VOLUME</span><strong>{compact.format(contract.volume)}</strong></div><div><span>SPREAD</span><strong>{money(contract.spreadPct, 1)}%</strong></div><div><span>DELTA</span><strong>{money(contract.delta)}</strong></div><div><span>LIQUIDITY</span><strong>{contract.liquidityScore}/100</strong></div></div></div>;
}

function Technical({ label, value, state }: { label: string; value: string; state: "bull" | "bear" | "neutral" }) {
  return <div className="technical"><span className={`state-dot ${state}`} /><div><span>{label}</span><strong>{value}</strong></div></div>;
}

function PriceChart({ bars, reference }: { bars: Bar[]; reference: number | null }) {
  const chart = useMemo(() => {
    const visible = bars.slice(-60);
    if (visible.length < 2) return null;
    const values = visible.flatMap((bar) => [bar.high, bar.low]);
    if (reference != null) values.push(reference);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const range = max - min || 1;
    const x = (index: number) => (index / (visible.length - 1)) * 1000;
    const y = (value: number) => 260 - ((value - min) / range) * 220;
    const points = visible.map((bar, index) => `${x(index)},${y(bar.close)}`).join(" ");
    const area = `0,280 ${points} 1000,280`;
    return { visible, min, max, points, area, referenceY: reference == null ? null : y(reference) };
  }, [bars, reference]);
  if (!chart) return <div className="chart-empty"><Activity size={24} />Chart populates when the live bar feed is available.</div>;
  return <div className="price-chart"><svg viewBox="0 0 1000 300" preserveAspectRatio="none" role="img" aria-label="Recent one-minute price chart"><defs><linearGradient id="price-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#087f5b" stopOpacity=".22"/><stop offset="100%" stopColor="#087f5b" stopOpacity="0"/></linearGradient></defs><g className="grid-lines"><line x1="0" x2="1000" y1="40" y2="40"/><line x1="0" x2="1000" y1="113" y2="113"/><line x1="0" x2="1000" y1="186" y2="186"/><line x1="0" x2="1000" y1="260" y2="260"/></g>{chart.referenceY != null ? <line className="reference-line" x1="0" x2="1000" y1={chart.referenceY} y2={chart.referenceY}/> : null}<polygon className="price-area" points={chart.area}/><polyline className="price-line" points={chart.points}/></svg><span className="chart-high">{money(chart.max)}</span><span className="chart-low">{money(chart.min)}</span></div>;
}

function ContractRow({ contract, rank, onSelect }: { contract: Contract; rank: number; onSelect?: (contract: Contract) => void }) {
  return <tr className={`${contract.eligible ? "" : "rejected"} clickable`} title={contract.rejectionReasons.length ? contract.rejectionReasons.join(", ") : "Click to inspect and trade"} onClick={() => onSelect?.(contract)}><td><span className="rank">{rank}</span></td><td className="mono contract-ticker">{contract.ticker}</td><td>{contract.dte}</td><td><span className={`side-pill ${contract.side}`}>{contract.side.toUpperCase()}</span></td><td>{money(contract.strike)}</td><td>{money(contract.bid)} / {money(contract.ask)}</td><td className="debit">${money(contract.ask * 100, 0)}</td><td>{money(contract.spreadPct, 1)}%</td><td>{contract.volume.toLocaleString()}</td><td>{contract.openInterest.toLocaleString()}</td><td>{money(contract.volumeToOpenInterest)}</td><td>{money(contract.delta)}</td><td>{contract.impliedVolatility == null ? "—" : `${money(contract.impliedVolatility * 100, 1)}%`}</td></tr>;
}
