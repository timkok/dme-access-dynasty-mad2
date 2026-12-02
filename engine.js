/*
 * 准入王朝 · 医疗福利版 (Market Access Dynasty · Medical Benefit) — engine.js  [MAD2]
 * Model: Opus-5.5 (claude-opus-5-5) · prompt MAD2-v1 · baseline: own MAD1 ZIP (sha256 cfb588c7…2fee)
 *
 * 纯逻辑、无 DOM。浏览器（经典 <script>，挂到 window.MAD）与 Node（require）共用。
 * 随机数：计数器式（seed × 季度 × 流名 → 哈希），不依赖调用顺序。所以“现在签”与“维持现状”两种情景
 * 共用同一条随机路径；相同种子 + 相同操作 => 存档逐字节一致。
 *
 * 全部公司、payer、GPO、MSO、药品名称均为虚构；所有商业数字均为“游戏化估算”。仅作游戏与研究用途。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MAD = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VERSION = 'MAD2-engine-2.0.0';
  const QUARTERS = 12;

  // ---------------------------------------------------------------------------
  // CONFIG. tag: Observed = 直接核实的公开原文；Derived = 由题设硬规则推出；待核实；游戏化估算
  // ---------------------------------------------------------------------------
  const CONFIG = {
    calendarStartYear: 2027,          // Assumption: 游戏 Q1 = 2027Q1（只用于判断生物类似药 8% 加成的“首次按 ASP 支付”是否早于 2027-12-31）
    medicareAddOn: 0.06,              // Observed(MedPAC/CMS): 一般 Part B 药 ASP+6%
    preAspWacAddOn: 0.03,             // 待核实: 无 ASP 时 WAC + 至多 3%（CMS Part B payment limits overview）
    sequestration: 0.02,              // 待核实: 2% 作用于 Medicare 程序支付部分
    medicareShare: 0.8,               // Medicare 支付 80%，患者 20% 共付 → 有效系数 1 − 0.8×0.02 = 0.984（作用在“已含加成的允许额”上）
    biosimAddOnQualifying: 0.08,      // Observed(CMS Biosimilar FAQ, 2022-10): 合格生物类似药 = 自身 ASP + 参照药 ASP × 8%
    biosimAddOnStandard: 0.06,        // Observed(同上): 非合格生物类似药 = 自身 ASP + 参照药 ASP × 6%
    biosimAddOnYears: 5,              // Observed: 5 年，自首次按 ASP 支付的日历季度第一天起
    biosimFirstAspDeadline: 2027 * 4 + 3, // Observed: 首次按 ASP 支付须在 2022-10-01 至 2027-12-31 之间（存为 year*4 + (q-1)）
    maFollowsMedicare: true,          // 待核实: MA 合同按 Medicare 费率（含加成、sequestration）支付；各合同不同。Biosimilar FAQ 未提 MA（Unknown）
    medicaidRateOfAsp: 1.00,          // 游戏化估算
    aspLagQuarters: 2,                // Observed(MedPAC 示例): 第 Q 季支付限额基于 Q−2 季销售
    promptPay: 0.02,                  // 游戏化估算；42 CFR 414.804 将即付/现金折扣列为价格让步（计入 ASP）
    distributionFee: 0.03,            // 游戏化估算；按 bona fide service fee，不计入 ASP（待核实）
    gpoAdminFee: 0.03,                // 游戏化估算；按 BFSF，不计入 ASP（待核实）
    payerRebateInAsp: false,          // 待核实（见 Design Doc §4）：默认不计入；balance.mjs --payer-rebate-in-asp 为敏感性
    medicaidBasicRebate: 0.231,       // 待核实
    inflationRebateQuarterlyCpi: 0.0075, // 待核实（极简版）
    jcodeQuarterDefault: 4,           // 游戏化估算
    newStartLoadingInjections: 3,     // 游戏化估算
    retention: 0.80,                  // 游戏化估算
    maLookbackDays: 365,              // Derived: 题设/42 CFR 422.136 “至少 365 天”；游戏取恰好 365 天，含第 365 天
    bcvaWaiverDenominator: 50,        // 视力 ≤20/50（Snellen 分母 ≥50）可豁免“先用分装贝伐”（PERSP-01，Assumption）
    bcvaWaiverShare: 0.30,            // 游戏化估算：需治疗 DME 患者中 BCVA ≤20/50 的比例（进入“无需 ST”分子）
    marginUtilPerDollar: 0.004,
    repCostPerQuarter: 75000,
    hubCost: [0, 1500000, 3500000, 6000000],
    annualOpexBudget: 60e6,           // 游戏化估算：每年运营+研究预算（代表、报销中心、证据、事件支出）。超出即“资源不足”
    patientsPerMillionLives: { Commercial: 900, MA: 2000, Medicaid: 1000, FFS: 1800 },
    wacMin: 800, wacMax: 4000, wacMaxAnnualIncrease: 0.10,
    rebateMax: 0.40,
    msoShareTargetDefault: 0.25,
    msoTargetRampStart: 0.08, msoTargetRampStep: 0.04, // 游戏化估算：份额目标从 8% 起每季 +4pt，直至合同目标
    scoreRef: { netContribution: 600e6, share: 0.25 }
  };

  // ---------------------------------------------------------------------------
  // Product catalog (all fictional). category = MAD2 统一类别串
  // ---------------------------------------------------------------------------
  const PRODUCTS = {
    player:  { name: '远澈 AT-731（玩家药，虚构新分子）', category: 'novel_long_acting', hasDME: true, offlabelPrereq: false, clin: 1.22, inj: 1.0, launchQ: 1 },
    bev:     { name: '分装贝伐珠单抗', category: 'compounded_bevacizumab', hasDME: false, offlabelPrereq: true, clin: 0.55, inj: 2.3, launchQ: -99, asp0: 65, aspDrift: 0, acqDisc: 0.15 },
    afl2:    { name: 'aflibercept 2 mg 参照药', category: 'aflibercept_2mg', hasDME: true, clin: 1.00, inj: 1.8, launchQ: -99, asp0: 1750, aspDrift: -0.01, acqDisc: 0.01 },
    aflHD:   { name: 'aflibercept 高剂量版', category: 'aflibercept_high_dose', hasDME: true, clin: 1.22, inj: 1.15, launchQ: -99, asp0: 2350, aspDrift: -0.004, acqDisc: 0.01 },
    bisp:    { name: '双靶点抗体', category: 'dual_target_antibody', hasDME: true, clin: 1.28, inj: 1.2, launchQ: -99, asp0: 2050, aspDrift: -0.004, acqDisc: 0.01 },
    bioA:    { name: 'aflibercept 生物类似药 A', category: 'aflibercept_biosimilar_a', hasDME: true, clin: 0.90, inj: 1.8, launchQ: -1, firstAspQ: -5, asp0: 1350, aspDrift: -0.03, acqDisc: 0.07, ref: 'afl2', wac0: 1450 },
    bioB:    { name: 'aflibercept 生物类似药 B', category: 'aflibercept_biosimilar_b', hasDME: true, clin: 0.90, inj: 1.8, launchQ: 4, asp0: 1250, aspDrift: -0.03, acqDisc: 0.08, ref: 'afl2', wac0: 1350 },
    bioC:    { name: 'aflibercept 生物类似药 C', category: 'aflibercept_biosimilar_c', hasDME: true, clin: 0.90, inj: 1.8, launchQ: 7, asp0: 1150, aspDrift: -0.03, acqDisc: 0.09, ref: 'afl2', wac0: 1250 },
    rani:    { name: 'ranibizumab 参照药', category: 'ranibizumab', hasDME: true, clin: 0.70, inj: 2.3, launchQ: -99, asp0: 1150, aspDrift: -0.01, acqDisc: 0.01 },
    raniBio: { name: 'ranibizumab 生物类似药 R1（游戏设定：无 DME 适应症）', category: 'ranibizumab_biosimilar', hasDME: false, clin: 0.60, inj: 2.3, launchQ: -99, firstAspQ: -8, asp0: 650, aspDrift: -0.02, acqDisc: 0.08, ref: 'rani' }
  };
  const PRODUCT_KEYS = Object.keys(PRODUCTS);
  const INITIAL_SHARE = { bev: 0.30, afl2: 0.30, aflHD: 0.11, bisp: 0.14, bioA: 0.04, rani: 0.11, raniBio: 0, player: 0, bioB: 0, bioC: 0 };

  // Category vocabulary for decide(): MAD2 strings + MAD1 aliases
  const CATEGORY_ALIASES = {
    novel_long_acting: 'novel_long_acting', player_new: 'novel_long_acting',
    compounded_bevacizumab: 'compounded_bevacizumab', bev_repack: 'compounded_bevacizumab',
    aflibercept_2mg: 'aflibercept_2mg', aflib_2mg_ref: 'aflibercept_2mg',
    aflibercept_high_dose: 'aflibercept_high_dose', aflib_hd: 'aflibercept_high_dose',
    dual_target_antibody: 'dual_target_antibody', bispecific: 'dual_target_antibody',
    aflibercept_biosimilar_a: 'aflibercept_biosimilar_a', aflibercept_biosimilar_b: 'aflibercept_biosimilar_b', aflibercept_biosimilar_c: 'aflibercept_biosimilar_c',
    aflib_biosimilar: 'aflibercept_biosimilar_b',
    ranibizumab: 'ranibizumab', ranibizumab_ref: 'ranibizumab',
    ranibizumab_biosimilar: 'ranibizumab_biosimilar'
  };
  // Catalog facts used by decide() (independent of the caller's has_dme_indication input)
  const CATEGORY_FACTS = {
    compounded_bevacizumab: { dmeLabelFixed: false, offlabelPrereq: true, note: 'FDA 标签为肿瘤；无获批 DME 适应症（目录事实，覆盖外部输入）' }
  };

  const PAYERS = [
    { id: 'P1', name: '北岭健康 · 商业', lob: 'Commercial', archetype: 'PERSP-01', livesM: 8.5, commPct: 1.15, prefThreshold: null, switchThreshold: 0.15 },
    { id: 'P2', name: '北岭健康 · Medicare Advantage', lob: 'MA', archetype: 'PERSP-01', livesM: 1.6, prefThreshold: null, switchThreshold: 0.15 },
    { id: 'P3', name: '合众保 · 商业', lob: 'Commercial', archetype: 'PERSP-02', livesM: 11.0, commPct: 1.12, prefThreshold: 0.15 },
    { id: 'P4', name: '合众保 · Medicare Advantage', lob: 'MA', archetype: 'PERSP-02', livesM: 3.2, prefThreshold: 0.15 },
    { id: 'P5', name: '合众保社区 · Managed Medicaid', lob: 'Medicaid', archetype: 'PERSP-02', livesM: 4.5, prefThreshold: 0.15 },
    { id: 'P6', name: '远景蓝盾 · 商业', lob: 'Commercial', archetype: 'PERSP-03', livesM: 10.0, commPct: 1.20, prefThreshold: 0.10 },
    { id: 'P7', name: '青峰视联 · 商业', lob: 'Commercial', archetype: 'PERSP-04', livesM: 4.0, commPct: 1.18, prefThreshold: 0.06 },
    { id: 'P8', name: '青峰视联 · Medicare Advantage', lob: 'MA', archetype: 'PERSP-05', livesM: 2.5, prefThreshold: 0.12 },
    { id: 'P9', name: '传统 Medicare FFS（虚构 MAC 辖区合计）', lob: 'FFS', archetype: 'PERSP-06', livesM: 29.0, prefThreshold: null }
  ];

  const GPO_LEVELS = { light: [0.02, 0.05, 0.08], medium: [0.04, 0.09, 0.13], deep: [0.08, 0.15, 0.22] };
  const GPOS = [
    { id: 'GPO1', name: '汇采联盟 GPO-α', basis: 'share', thresholds: [0, 0.10, 0.20], term: 4 },
    { id: 'GPO2', name: '明眸采购网 GPO-β', basis: 'units', thresholds: [0, 2500, 6000], term: 4 }
  ];
  const MSOS = [
    { id: 'MSO1', name: '清远视网膜伙伴', share0: 0.13, gpo: 'GPO1', minRebate: 0.08, pe: false, term: 8 },
    { id: 'MSO2', name: '东岸视网膜集团', share0: 0.10, gpo: 'GPO2', minRebate: 0.10, pe: false, term: 8 },
    { id: 'MSO3', name: '顶峰眼科平台（私募背景）', share0: 0.07, gpo: 'GPO1', minRebate: 0.12, pe: true, term: 8 }
  ];
  const CHANNELS = [
    { id: 'IND1', name: '独立诊所（GPO-α 成员）', gpo: 'GPO1', mso: null, share0: 0.39 },
    { id: 'IND2', name: '独立诊所（GPO-β 成员）', gpo: 'GPO2', mso: null, share0: 0.31 },
    { id: 'MSO1', name: '清远视网膜伙伴', gpo: 'GPO1', mso: 'MSO1', share0: 0.13 },
    { id: 'MSO2', name: '东岸视网膜集团', gpo: 'GPO2', mso: 'MSO2', share0: 0.10 },
    { id: 'MSO3', name: '顶峰眼科平台（私募）', gpo: 'GPO1', mso: 'MSO3', share0: 0.07 }
  ];

  const EVIDENCE = {
    interval: { name: '给药间隔延长数据（Q16W 维持）', cost: 25e6, quarters: 2, score: 1, clin: 0.08, minQ: 1 },
    bcva:     { name: 'BCVA ≤20/50 亚组分析', cost: 15e6, quarters: 2, score: 1, clin: 0.06, minQ: 1 },
    h2h:      { name: '与 aflibercept 参照药头对头研究', cost: 60e6, quarters: 4, score: 2, clin: 0.12, minQ: 1 },
    rwe:      { name: '真实世界数据（RWE）', cost: 8e6, quarters: 3, score: 1, clin: 0.05, minQ: 3 }
  };

  const STATUSES = ['preferred_no_st', 'pa_only', 'step_bev', 'step_aflibercept_any', 'step_aflibercept_all', 'launch_review', 'exception_only', 'coding_review_only', 'not_dme_indicated', 'Unknown'];
  const STATUS_LABEL = {
    preferred_no_st: '优选（无 ST）', pa_only: '仅需 PA', step_bev: '须先用分装贝伐',
    step_aflibercept_any: '须先用优选 aflibercept（任一）', step_aflibercept_all: '须先用全部优选 aflibercept',
    launch_review: '上市审查期', exception_only: '仅限例外', coding_review_only: '传统 Medicare：仅编码理赔审核',
    not_dme_indicated: '无获批 DME 适应症', Unknown: 'Unknown'
  };
  // MAD1 internal → MAD2 status (README 映射表)
  const MAD1_STATUS_MAP = { preferred_no_st: 'preferred_no_st', pa_only: 'pa_only', step_bev: 'step_bev', step_aflib_any: 'step_aflibercept_any', step_aflib_all: 'step_aflibercept_all', launch_review: 'launch_review', exception_only: 'exception_only', no_um_ffs: 'coding_review_only', not_covered_for_dme: 'not_dme_indicated', off_label_step_agent: 'not_dme_indicated', unknown: 'Unknown' };
  const NO_ST_STATUSES = ['preferred_no_st', 'pa_only', 'coding_review_only'];
  const STEP_STATUSES = ['step_bev', 'step_aflibercept_any', 'step_aflibercept_all'];

  // ---------------------------------------------------------------------------
  // Counter-based RNG: value = f(seed, quarter, stream, index). No hidden sequential state.
  // ---------------------------------------------------------------------------
  function hashStr(s) { let h = 2166136261 >>> 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h; }
  function mulberry(a) {
    let t = (a + 0x6D2B79F5) >>> 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function rng(seed, q, stream, i) { return mulberry((seed ^ hashStr(stream + '|' + q + '|' + (i || 0))) >>> 0); }
  function rngInt(seed, q, stream, i, lo, hi) { return lo + Math.floor(rng(seed, q, stream, i) * (hi - lo + 1)); }
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const round2 = (x) => Math.round(x * 100) / 100;
  const calIndex = (q) => CONFIG.calendarStartYear * 4 + (q - 1); // year*4 + (quarter-1)
  const calLabel = (q) => { const c = calIndex(q); return `${Math.floor(c / 4)}Q${(c % 4) + 1}`; };

  // ---------------------------------------------------------------------------
  // decide(payer, drug, quarter, context)
  //   payer   { archetype, lob | line_of_business }
  //   drug    { category, has_dme_indication: true|false|'Unknown' }
  //   quarter 该药上市后第几季（1 = 上市季）
  //   context { contracted, rebatePct, evidence, priceIndex, bevShortage, payerSwitched, permanentJcode,
  //             patient: { same_drug_days_ago, history_complete, bcva_snellen, prerequisite_shortage } }
  //   returns { status, pa, st, st_detail, prerequisites, logic, exceptions, dose_limits, continuation,
  //             confidence, evidence_tag, dme_indicated, offlabel_prerequisite, plan_status, patient_level }
  // ---------------------------------------------------------------------------
  const LOB_ALIASES = {
    'commercial': 'Commercial', '商业': 'Commercial',
    'medicare advantage': 'MA', 'ma': 'MA',
    'managed medicaid': 'Medicaid', 'medicaid': 'Medicaid',
    'traditional medicare ffs': 'FFS', 'traditional medicare': 'FFS', 'medicare ffs': 'FFS', 'ffs': 'FFS', 'original medicare': 'FFS'
  };
  function normLob(l) { if (l == null) return null; return LOB_ALIASES[String(l).trim().toLowerCase()] || null; }
  function tri(v) { // → true | false | 'Unknown' | null(absent)
    if (v === true || v === false) return v;
    if (v == null) return null;
    const s = String(v).trim().toLowerCase();
    if (s === '') return null;
    if (['true', '1', 'yes', 'y', '是'].includes(s)) return true;
    if (['false', '0', 'no', 'n', '否'].includes(s)) return false;
    return 'Unknown';
  }
  function parseDays(v) {
    if (v == null) return null;
    const s = String(v).trim();
    if (s === '') return null;
    if (/^unknown$/i.test(s)) return 'Unknown';
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : 'Unknown';
  }
  function parseBcva(v) { // returns {worseOrEqual2050: true|false|'Unknown'} or null
    if (v == null) return null;
    const s = String(v).trim();
    if (s === '') return null;
    const m = s.match(/^20\s*\/\s*(\d+(?:\.\d+)?)$/);
    if (!m) return 'Unknown';
    return Number(m[1]) >= CONFIG.bcvaWaiverDenominator;
  }
  function normCat(c) { if (c == null) return null; return CATEGORY_ALIASES[String(c).trim().toLowerCase()] || null; }
  const isAflCat = (c) => c === 'aflibercept_2mg' || c === 'aflibercept_high_dose' || /^aflibercept_biosimilar/.test(c);
  const isAflBiosim = (c) => /^aflibercept_biosimilar/.test(c);

  const NATIVE_LOB = {
    'PERSP-01': ['Commercial', 'MA'], 'PERSP-02': ['MA', 'Medicaid', 'Commercial'], 'PERSP-03': ['Commercial'],
    'PERSP-04': ['Commercial', 'MA'], 'PERSP-05': ['MA'], 'PERSP-06': ['FFS']
  };
  const BASE_REVIEW = { 'PERSP-01': 2, 'PERSP-02': 2, 'PERSP-03': 3, 'PERSP-04': 1, 'PERSP-05': 1 };
  const STD_EXCEPTIONS = ['既往 365 天内已用同药（续用）', '对前置药不耐受或禁忌'];

  function evidenceScoreOf(ev) { ev = ev || {}; return (ev.interval ? 1 : 0) + (ev.bcva ? 1 : 0) + (ev.h2h ? 2 : 0) + (ev.rwe ? 1 : 0); }

  function out(o) {
    return Object.assign({
      status: 'Unknown', pa: 'Unknown', st: 'Unknown', st_detail: { type: 'none', applies_to: 'n/a', lookback_days: null },
      prerequisites: [], logic: '', exceptions: [], dose_limits: '', continuation: '', confidence: 'Unknown', evidence_tag: 'Unknown',
      dme_indicated: 'Unknown', offlabel_prerequisite: false, plan_status: null, patient_level: false
    }, o);
  }
  function stepObj(type) { return { type, applies_to: type === 'none' ? 'n/a' : 'new_patients', lookback_days: null }; }

  function decide(payer, drug, quarter, context) {
    context = context || {}; payer = payer || {}; drug = drug || {};
    const arch = String(payer.archetype || '').trim().toUpperCase();
    const lob = normLob(payer.lob != null ? payer.lob : payer.line_of_business);
    const cat = normCat(drug.category != null ? drug.category : drug.drug_category);
    const inDME = tri(drug.has_dme_indication !== undefined ? drug.has_dme_indication : drug.hasDME);
    const q = Number(quarter);
    const contracted = tri(context.contracted) === true || (context.rebatePct || 0) > 0;
    const rebate = context.rebatePct || (contracted ? 0.20 : 0); // contracted without pct ⇒ assume it meets the archetype threshold
    const ev = context.evidence || {};
    const evScore = evidenceScoreOf(ev);
    const priceIndex = context.priceIndex != null ? context.priceIndex : 1.0;
    const patient = context.patient || null;

    if (!lob) return out({ logic: '业务线无法识别，不作判断。' });
    if (!cat) return out({ logic: '药品类别无法识别，不作判断。' });
    if (!Number.isFinite(q) || q < 1) return out({ logic: 'quarter 无效（需 ≥1，1 = 上市季）。' });

    // ---- Question 1: does the candidate have an approved DME indication? (catalog facts override input for fixed classes)
    const fact = CATEGORY_FACTS[cat];
    let dme = inDME;
    let conflictNote = '';
    if (fact && fact.dmeLabelFixed === false) {
      if (inDME === true) conflictNote = '（外部输入称有 DME 适应症，与目录事实冲突，按目录：无）';
      dme = false;
    }
    // ---- Question 2: can it serve as an off-label prerequisite (step-1 agent)?
    const offlabel = !!(fact && fact.offlabelPrereq);
    const offlabelNote = offlabel
      ? (lob === 'FFS' ? ' 第二问：可作超说明书前置治疗——传统 Medicare 由 MAC 按 compendia 支持的 off-label 用途审理。'
        : ' 第二问：可作超说明书前置治疗——仅当 payer 政策明文列为步骤药（PERSP-01 型）时；这不等于获批 DME 适应症。')
      : '';

    if (dme === null || dme === 'Unknown') {
      return out({ logic: 'has_dme_indication 缺失或为 Unknown，无法判断是否获批 DME 适应症；不外推湿性 AMD 或肿瘤条款。' + offlabelNote, offlabel_prerequisite: offlabel, dme_indicated: 'Unknown' });
    }
    if (dme === false) {
      return out({
        status: 'not_dme_indicated', pa: false, st: false, confidence: 0.9, evidence_tag: 'Derived', dme_indicated: false, offlabel_prerequisite: offlabel, plan_status: 'not_dme_indicated',
        logic: '第一问：无获批 DME 适应症' + conflictNote + '，不判为 DME 可用；湿性 AMD 或肿瘤适应症条款不外推到 DME。' + offlabelNote
      });
    }
    // ---- Traditional Medicare FFS: coding/claims review only (hard rule)
    if (lob === 'FFS') {
      if (arch && !NATIVE_LOB[arch]) return out({ logic: '原型无法识别：' + arch, dme_indicated: true });
      const misc = cat === 'novel_long_acting' && context.permanentJcode === false;
      return out({
        status: 'coding_review_only', pa: false, st: false, st_detail: stepObj('none'), confidence: 0.9, evidence_tag: 'Derived', dme_indicated: true, plan_status: 'coding_review_only',
        logic: '传统 Medicare（MAC）不设 PA 和 step therapy，只做理赔编码审核：HCPCS–ICD-10 配对、与注射操作码同报、RT/LT、JW/JZ。' +
          (misc ? '尚无永久 J-code：未分类编码 + NDC + 发票申报，人工审核导致拒付/延迟上升。' : '') + '患者级字段（同药史、视力、短缺）不改变结论。',
        dose_limits: '按 LCD/说明书；超说明书间隔需病历支持（事后审计）', continuation: '无续用 PA'
      });
    }
    if (arch === 'PERSP-06') return out({ logic: 'PERSP-06 仅适用于传统 Medicare FFS，不能外推到 ' + lob + '。', dme_indicated: true });
    if (!NATIVE_LOB[arch]) return out({ logic: '原型无法识别：' + (arch || '(空)'), dme_indicated: true });

    const native = NATIVE_LOB[arch].includes(lob);
    let r = cat === 'novel_long_acting'
      ? decidePlayer(arch, lob, q, { contracted, rebate, ev, evScore, priceIndex, ctx: context })
      : decideCompetitor(arch, lob, cat, q, { contracted, ctx: context });
    r.confidence = native ? (r.status === 'launch_review' ? 0.4 : 0.6) : 0.35;
    if (!native) r.logic += `（原型 ${arch} 未定义 ${lob}，为外推）`;
    r.evidence_tag = 'Simulated';
    r.dme_indicated = true;
    r.plan_status = r.status;
    r.pa = !!r.pa;
    const hasStep = r.st_detail && r.st_detail.type !== 'none';
    if (lob === 'MA' && hasStep) {
      r.st_detail = Object.assign({}, r.st_detail, { applies_to: 'new_patients_only', lookback_days: CONFIG.maLookbackDays });
      r.logic += ` MA：ST 只适用于新启用该药者；回溯 ${CONFIG.maLookbackDays} 天（含第 ${CONFIG.maLookbackDays} 天）内有同药已付理赔者视为续用，不受 ST。`;
      if (arch === 'PERSP-05') r.logic += ' 回溯只计已获授权的付费理赔（不含样品）——Personas.json，Assumption。';
    }
    r.st = hasStep;
    if (patient) r = applyPatient(r, lob, patient);
    return out(r);
  }

  // Patient-level refinement of a plan-level decision
  function applyPatient(r, lob, p) {
    const days = parseDays(p.same_drug_days_ago);
    const hist = tri(p.history_complete);
    const bcva = parseBcva(p.bcva_snellen);
    const shortage = normCat(p.prerequisite_shortage) || (p.prerequisite_shortage && String(p.prerequisite_shortage).trim() !== '' && !/^(none|false|no|无)$/i.test(String(p.prerequisite_shortage).trim()) ? 'Unknown' : null);
    const anyField = days !== null || hist !== null || bcva !== null || shortage !== null;
    if (!anyField) return r;
    r.patient_level = true;
    const notes = [];
    if (!STEP_STATUSES.includes(r.status)) {
      notes.push(`计划状态 ${r.status} 不含 ST；患者级字段不改变结论` + (r.status === 'exception_only' ? '（PERSP-03 非优选不认续用豁免）' : ''));
      r.logic += ' 患者级：' + notes.join('；') + '。';
      return r;
    }
    // continuation (same drug within lookback)
    let cont; // true | false | 'Unknown'
    if (days === 'Unknown') cont = hist === true ? false : 'Unknown';
    else if (days !== null) cont = days <= CONFIG.maLookbackDays;
    else cont = hist === true ? false : (hist === null ? null : 'Unknown');
    const waivers = []; const unknowns = [];
    if (cont === true) waivers.push(lob === 'MA' ? `${days} 天前用过同药（≤${CONFIG.maLookbackDays} 天）：非新启用，MA 不得适用 ST` : `${days} 天前用过同药：续用豁免（需病历）`);
    else if (cont === 'Unknown') unknowns.push(lob === 'MA' ? `无法确认 ${CONFIG.maLookbackDays} 天内是否用过同药（记录不完整/未知），MA 新启用判定未定` : '同药续用史未知');
    else if (cont === false) notes.push(days !== null ? `${days} 天前用过同药（>${CONFIG.maLookbackDays} 天）：按新启用` : '回溯记录完整且无同药：按新启用');
    if (r.status === 'step_bev') {
      if (bcva === true) waivers.push(`视力 ${p.bcva_snellen}（≤20/50）：豁免先用分装贝伐`);
      else if (bcva === 'Unknown') unknowns.push('视力未知/无法解析，≤20/50 豁免未定');
      else if (bcva === false) notes.push(`视力 ${p.bcva_snellen} 优于 20/50：无视力豁免`);
      if (shortage === 'compounded_bevacizumab') waivers.push('分装贝伐短缺：供应豁免');
      else if (shortage === 'Unknown') unknowns.push('短缺品种无法识别');
      else if (shortage) notes.push(`短缺的是 ${shortage}，不是指定前置药（分装贝伐），无供应豁免`);
    } else if (r.status === 'step_aflibercept_all') {
      if (shortage && shortage !== 'Unknown' && isAflCat(shortage)) { r.status = 'step_aflibercept_any'; r.prerequisites = ['先用其余可得的优选 aflibercept 任一']; notes.push(`${shortage} 短缺：“全部”要求降为“其余任一”`); }
      else if (shortage === 'Unknown') unknowns.push('短缺品种无法识别');
      if (bcva !== null) notes.push('视力豁免只针对贝伐步骤（Assumption），不适用于 aflibercept 步骤');
    } else if (r.status === 'step_aflibercept_any') {
      if (shortage && shortage !== 'Unknown' && isAflCat(shortage)) notes.push(`${shortage} 短缺，但“任一”仍可用其他优选 aflibercept 满足`);
      else if (shortage === 'Unknown') unknowns.push('短缺品种无法识别');
      if (bcva !== null) notes.push('视力豁免只针对贝伐步骤（Assumption）');
    }
    if (waivers.length) {
      r.status = 'pa_only'; r.st = false; r.prerequisites = ['PA（附豁免文件）'];
      r.logic += ' 患者级：' + waivers.join('；') + (notes.length ? '；' + notes.join('；') : '') + '。结论：免 ST，仍需 PA。';
    } else if (unknowns.length) {
      r.status = 'Unknown'; r.st = 'Unknown'; r.confidence = 'Unknown';
      r.logic += ' 患者级：' + unknowns.join('；') + (notes.length ? '；' + notes.join('；') : '') + `。未知信息会改变结论（若满足则免 ST，否则 ${r.plan_status}），保留 Unknown。`;
    } else {
      r.st = true;
      r.logic += ' 患者级：' + (notes.length ? notes.join('；') : '无豁免') + `。结论：适用 ST（${r.status}）。`;
    }
    return r;
  }

  function decidePlayer(arch, lob, q, o) {
    const { contracted, rebate, ev, evScore, priceIndex, ctx } = o;
    let L = BASE_REVIEW[arch];
    if (evScore >= 2) L -= 1;
    if (contracted && rebate >= 0.05) L -= 1;
    if (priceIndex > 1.25) L += 1;
    L = Math.max(0, L);
    const exc = ['BCVA ≤20/50（仅贝伐步骤）', ...STD_EXCEPTIONS];
    if (q <= L) {
      return { status: 'launch_review', pa: true, st_detail: stepObj('none'), prerequisites: ['医学必要性个案审批'],
        logic: `${arch} 新品上市审查期约 ${L} 季（基础 ${BASE_REVIEW[arch]}；证据分≥2 −1；签约 −1；价格指数 ${round2(priceIndex)} >1.25 则 +1）。仅个案医学必要性批准。`,
        exceptions: ['医学必要性个案'], dose_limits: '按说明书', continuation: '审查期结束后重新评估' };
    }
    const doseStd = '负荷 3 剂（每 4 周）后间隔 ≥8 周，目标 Q12W–Q16W；OCT 示复发可缩至 ≥28 天（需记录）';
    const cont = '每 12 个月提交应答记录（BCVA/OCT）';
    switch (arch) {
      case 'PERSP-01': {
        if (ctx.bevShortage) return { status: 'pa_only', pa: true, st_detail: stepObj('none'), prerequisites: ['PA'], logic: 'PERSP-01：分装贝伐断供期间暂停贝伐步骤（供应豁免），仅需 PA。', exceptions: exc, dose_limits: doseStd, continuation: cont };
        if (ctx.payerSwitched) {
          if (contracted && rebate >= 0.15) return { status: 'preferred_no_st', pa: true, st_detail: stepObj('none'), prerequisites: ['PA'], logic: 'PERSP-01（已改为指定 aflibercept 优先）：玩家药签 ≥15% 返利，列为指定优选之一。', exceptions: exc, dose_limits: doseStd, continuation: cont };
          return { status: 'step_aflibercept_any', pa: true, st_detail: stepObj('aflibercept_any'), prerequisites: ['aflibercept_2mg', 'aflibercept_biosimilar_a'], logic: 'PERSP-01 首选已改为指定 aflibercept：未签约品种须先用指定优选 aflibercept 任一。', exceptions: exc, dose_limits: doseStd, continuation: cont };
        }
        if (evScore >= 4 && q >= 5) return { status: 'pa_only', pa: true, st_detail: stepObj('none'), prerequisites: ['PA'], logic: `PERSP-01：证据分 ${evScore} ≥4，年度复审后取消贝伐步骤。`, exceptions: exc, dose_limits: doseStd, continuation: cont };
        return { status: 'step_bev', pa: true, st_detail: stepObj('bev'), prerequisites: ['compounded_bevacizumab'],
          logic: 'PERSP-01 成本最小化：品牌/生物类似药前须先用分装贝伐（≥3 针疗效不足或不耐受）。签返利不能取消贝伐步骤。',
          exceptions: ['BCVA ≤20/50', '既往 365 天内已用同药（续用）', '分装贝伐短缺或无菌配制安全顾虑', '对贝伐不耐受或禁忌'], dose_limits: doseStd, continuation: cont };
      }
      case 'PERSP-02': {
        if (contracted && rebate >= 0.15) return { status: 'preferred_no_st', pa: true, st_detail: stepObj('none'), prerequisites: ['PA（DME 诊断与剂量）'], logic: `PERSP-02：签医疗福利返利 ${Math.round(rebate * 100)}%（门槛 15%），与参照药组合并列优选。`, exceptions: exc, dose_limits: doseStd, continuation: cont };
        if (priceIndex > 1.2) return { status: 'step_aflibercept_all', pa: true, st_detail: stepObj('aflibercept_all'), prerequisites: ['aflibercept_2mg', 'aflibercept_high_dose', 'aflibercept_biosimilar_a'], logic: `PERSP-02：未签约且价格指数 ${round2(priceIndex)} >1.2，须先用全部优选 aflibercept。`, exceptions: exc, dose_limits: doseStd, continuation: cont };
        return { status: 'step_aflibercept_any', pa: true, st_detail: stepObj('aflibercept_any'), prerequisites: ['aflibercept_2mg', 'aflibercept_high_dose', 'aflibercept_biosimilar_a'], logic: 'PERSP-02：未签约，非优选，须先用优选 aflibercept 任一；DME 不设贝伐步骤。', exceptions: exc, dose_limits: doseStd, continuation: cont };
      }
      case 'PERSP-03': {
        if (priceIndex <= 1.15 || (contracted && rebate >= 0.10) || evScore >= 2)
          return { status: 'preferred_no_st', pa: false, st_detail: stepObj('none'), prerequisites: [], logic: 'PERSP-03：审查期满纳入优选清单，优选间无 ST，以剂量上限控费。', exceptions: [], dose_limits: '≤12 剂/年/眼' + (ev.interval ? '；有 Q16W 数据' : ''), continuation: cont };
        return { status: 'exception_only', pa: true, st_detail: stepObj('aflibercept_all'), prerequisites: ['全部优选药物失败或禁忌'], logic: `PERSP-03：未纳入（价格指数 ${round2(priceIndex)}、未签约、证据分 ${evScore}），非优选仅限例外，现用者可能被要求换药。`, exceptions: ['全部优选失败或禁忌'], dose_limits: '≤12 剂/年/眼', continuation: cont };
      }
      case 'PERSP-04': {
        if (ev.interval || evScore >= 2 || (contracted && rebate >= 0.06)) return { status: 'preferred_no_st', pa: true, st_detail: stepObj('none'), prerequisites: ['PA（基线 BCVA、OCT CST）'], logic: 'PERSP-04 耐久导向：有间隔/亚组证据或签约，列优选。', exceptions: exc, dose_limits: doseStd, continuation: cont };
        return { status: 'pa_only', pa: true, st_detail: stepObj('none'), prerequisites: ['PA（基线 BCVA、OCT）'], logic: 'PERSP-04：无步骤，按临床文件 PA。', exceptions: exc, dose_limits: doseStd, continuation: cont };
      }
      case 'PERSP-05': {
        if (contracted && rebate >= 0.12) return { status: 'preferred_no_st', pa: true, st_detail: stepObj('none'), prerequisites: ['PA'], logic: 'PERSP-05（MA 合规）：签约后列优选；遵循 LCD，不得比传统 Medicare 基本覆盖更严。', exceptions: exc, dose_limits: doseStd, continuation: cont };
        return { status: 'step_aflibercept_any', pa: true, st_detail: stepObj('aflibercept_any'), prerequisites: ['aflibercept_2mg', 'aflibercept_high_dose', 'aflibercept_biosimilar_a'], logic: 'PERSP-05：未签约，新启用者先用优选 aflibercept 任一。', exceptions: exc, dose_limits: doseStd, continuation: cont };
      }
    }
    return { status: 'Unknown', logic: '无规则' };
  }

  function decideCompetitor(arch, lob, cat, q, o) {
    const { contracted, ctx } = o;
    const pref = (why, pa = true) => ({ status: 'preferred_no_st', pa, st_detail: stepObj('none'), prerequisites: pa ? ['PA'] : [], logic: why, exceptions: STD_EXCEPTIONS.slice() });
    const paOnly = (why) => ({ status: 'pa_only', pa: true, st_detail: stepObj('none'), prerequisites: ['PA'], logic: why, exceptions: STD_EXCEPTIONS.slice() });
    const stepAfl = (why) => ({ status: 'step_aflibercept_any', pa: true, st_detail: stepObj('aflibercept_any'), prerequisites: ['aflibercept_2mg', 'aflibercept_high_dose', 'aflibercept_biosimilar_a'], logic: why, exceptions: STD_EXCEPTIONS.slice() });
    const stepBev = (why) => ({ status: 'step_bev', pa: true, st_detail: stepObj('bev'), prerequisites: ['compounded_bevacizumab'], logic: why, exceptions: ['BCVA ≤20/50', '既往 365 天内已用同药（续用）', '分装贝伐短缺'] });
    const review = (why) => ({ status: 'launch_review', pa: true, st_detail: stepObj('none'), prerequisites: ['医学必要性个案审批'], logic: why, exceptions: ['医学必要性个案'] });
    switch (arch) {
      case 'PERSP-01':
        if (ctx.bevShortage) return paOnly('PERSP-01：分装贝伐断供期间暂停贝伐步骤。');
        if (ctx.payerSwitched) {
          if (contracted && (cat === 'aflibercept_2mg' || cat === 'aflibercept_biosimilar_a')) return pref('PERSP-01（已改为指定 aflibercept）：该品种为指定优选。');
          return stepAfl('PERSP-01（已改为指定 aflibercept）：非指定品种须先用指定 aflibercept。');
        }
        return stepBev('PERSP-01：品牌/生物类似药前须先用分装贝伐。');
      case 'PERSP-02':
        if (contracted) return pref('PERSP-02：签约组合（参照药 + 选定首发生物类似药）优选，DME 不设贝伐步骤。');
        return stepAfl('PERSP-02：未签约品种（后进入生物类似药、其他分子）非优选，须先用优选 aflibercept。');
      case 'PERSP-03': {
        const since = ctx.sinceLaunch != null ? ctx.sinceLaunch : q;
        if (isAflBiosim(cat) && !contracted && since <= 3) return review('PERSP-03：新上市生物类似药放入上市审查期。');
        return pref('PERSP-03：已上市优选品种之间无 ST；≤12 剂/年/眼。', false);
      }
      case 'PERSP-04':
        if (cat === 'aflibercept_high_dose' || cat === 'dual_target_antibody') return pref('PERSP-04：长效品种列优选。');
        return paOnly('PERSP-04：按临床文件 PA，无步骤。');
      case 'PERSP-05':
        if (cat === 'aflibercept_2mg' || cat === 'aflibercept_high_dose' || (isAflBiosim(cat) && contracted)) return pref('PERSP-05：aflibercept 优选。');
        return stepAfl('PERSP-05：新启用者先用优选 aflibercept。');
    }
    return { status: 'Unknown', logic: '无规则' };
  }

  // ---------------------------------------------------------------------------
  // Game state
  // ---------------------------------------------------------------------------
  function newGame(seed, opts) {
    opts = opts || {};
    seed = (Number(seed) >>> 0) || 1;
    const wac = opts.wac || 2400;
    const state = {
      version: VERSION, seed, quarter: 1, over: false,
      wac, wacHistory: {}, lastPriceSetQ: 0, launchWac: wac,
      reps: opts.reps != null ? opts.reps : 80, hub: opts.hub != null ? opts.hub : 1,
      gpo: {}, mso: {}, payerContracts: {},
      evidence: { interval: null, bcva: null, h2h: null, rwe: null },
      channelShare: {}, shares: {}, satisfaction: {},
      aspSales: {}, aspPay: {}, aspLedger: [], compAsp: {},
      budget: { year: 1, spent: 0 },
      flags: { jcodeQ: CONFIG.jcodeQuarterDefault, bevShortageStart: 0, bevShortageUntil: 0, bevShortageAccess: 1, payerSwitched: false, payerSwitchQ: 0, guideline: false,
        safety: null, compProtocol: {}, playerBonusUntil: 0, playerBonus: 0, frictionReliefUntil: 0, repsBlockedQ: 0, satPenalty: 0,
        priceWarStart: 0, priceWarUntil: 0, priceWarExtra: 0, aspComplaintDone: false },
      msoStatus: {}, // per MSO: { misses, protocolSuspended }
      events: [], pendingEvent: null, eventLog: [], actionLog: [],
      history: [], log: [], cum: { gross: 0, net: 0, spend: 0, contribution: 0 },
      launch: { bioB: 0, bioC: 0 }, pendingSpend: 0
    };
    for (const c of CHANNELS) { state.channelShare[c.id] = c.share0; state.satisfaction[c.id] = 60; }
    for (const m of MSOS) state.msoStatus[m.id] = { misses: 0, protocolSuspended: false, earnedLastQ: null };
    for (const p of PAYERS) for (const c of CHANNELS) state.shares[p.id + '|' + c.id] = Object.assign({}, INITIAL_SHARE);
    state.launch.bioB = rngInt(seed, 0, 'launchB', 0, 3, 5);
    state.launch.bioC = rngInt(seed, 0, 'launchC', 0, 6, 8);
    const sch = [];
    if (rng(seed, 0, 'jcode?', 0) < 0.5) sch.push({ id: 'jcode_delay', q: rngInt(seed, 0, 'jcodeQ', 0, 2, 3) });
    sch.push({ id: 'bev_shortage', q: rngInt(seed, 0, 'bevQ', 0, 3, 5) });
    sch.push({ id: 'mso_merger', q: rngInt(seed, 0, 'msoQ', 0, 4, 6) });
    sch.push({ id: 'payer_switch', q: rngInt(seed, 0, 'switchQ', 0, 5, 7) });
    sch.push({ id: 'safety_signal', q: rngInt(seed, 0, 'safetyQ', 0, 6, 8), target: rng(seed, 0, 'safetyT', 0) < 0.5 ? 'bisp' : 'aflHD' });
    sch.push({ id: 'guideline', q: rngInt(seed, 0, 'guideQ', 0, 7, 9) });
    sch.push({ id: 'biosim_price_war', q: state.launch.bioC });
    state.events = sch.sort((a, b) => a.q - b.q || a.id.localeCompare(b.id));
    computeCompAsp(state);
    log(state, `新局：种子 ${seed}；日历假设 Q1 = ${calLabel(1)}。生物类似药 B 计划 Q${state.launch.bioB} 上市，C Q${state.launch.bioC}。`);
    triggerEvents(state);
    return state;
  }

  function log(state, msg) { state.log.push({ q: state.quarter, msg }); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function save(state) { return JSON.stringify(state); }
  function load(text) {
    const s = typeof text === 'string' ? JSON.parse(text) : clone(text);
    if (!s || s.version !== VERSION) throw new Error('存档版本不匹配或已损坏');
    return s;
  }
  function launchQ(state, key) { if (key === 'bioB') return state.launch.bioB; if (key === 'bioC') return state.launch.bioC; return PRODUCTS[key].launchQ; }
  function isLaunched(state, key, q) { return launchQ(state, key) <= q; }
  // First quarter a biosimilar is paid on its own ASP (two quarters after launch, ASP lag)
  function firstAspQ(state, key) { const P = PRODUCTS[key]; if (P.firstAspQ != null) return P.firstAspQ; return launchQ(state, key) + CONFIG.aspLagQuarters; }

  function computeCompAsp(state) {
    for (let q = 1; q <= QUARTERS + 2; q++) {
      const row = {};
      let biosimCount = 0;
      for (const k of ['bioA', 'bioB', 'bioC']) if (isLaunched(state, k, q)) biosimCount++;
      for (const k of PRODUCT_KEYS) {
        if (k === 'player') continue;
        const P = PRODUCTS[k];
        const age = Math.max(0, q - Math.max(1, launchQ(state, k)));
        let asp = P.asp0 * Math.pow(1 + P.aspDrift, age);
        if (k === 'afl2') asp *= Math.pow(0.985, Math.max(0, biosimCount - 1) * Math.max(0, q - 3));
        row[k] = asp;
      }
      state.compAsp[q] = row;
    }
  }
  function compAspAt(state, k, q) {
    let a = state.compAsp[q][k];
    if (state.flags.priceWarStart && q >= state.flags.priceWarStart && (k === 'afl2' || /^bio/.test(k))) a *= 0.95;
    return a;
  }

  // ---------------------------------------------------------------------------
  // Payment rules
  // ---------------------------------------------------------------------------
  function seqFactor() { return 1 - CONFIG.medicareShare * CONFIG.sequestration; }
  function isMedicareType(lob) { return lob === 'FFS' || (lob === 'MA' && CONFIG.maFollowsMedicare); }
  function playerPaymentAsp(state, q) { const v = state.aspPay[q]; return v == null ? null : v; }

  // Biosimilar Medicare payment status in quarter q (CMS Biosimilar FAQ, 2022-10)
  function biosimPaymentRule(state, key, q) {
    const P = PRODUCTS[key];
    const ref = compAspAt(state, P.ref, q);
    const fq = firstAspQ(state, key);
    if (q < fq) return { basis: 'WAC', pct: CONFIG.preAspWacAddOn, ofRef: false, ref, qualifying: false, inWindow: false, note: '尚无 ASP：按 WAC+3%（待核实）' };
    const own = compAspAt(state, key, q);
    const firstCal = calIndex(fq);
    const eligibleStart = firstCal <= CONFIG.biosimFirstAspDeadline; // first ASP-based payment by 2027-12-31
    const inWindow = eligibleStart && (calIndex(q) - firstCal) < CONFIG.biosimAddOnYears * 4;
    const qualifying = own <= ref; // checked every quarter
    const pct = inWindow && qualifying ? CONFIG.biosimAddOnQualifying : CONFIG.biosimAddOnStandard;
    return { basis: 'ASP', pct, ofRef: true, ref, own, qualifying, inWindow, eligibleStart, firstAspCal: calLabel(fq),
      note: `首次按 ASP 支付 ${calLabel(fq)}；${eligibleStart ? '' : '晚于 2027-12-31，不享 8%；'}${inWindow ? '在 5 年期内；' : ''}${qualifying ? '自身 ASP ≤ 参照药' : '自身 ASP > 参照药'} → 加成 = 参照药 ASP × ${Math.round(pct * 100)}%` };
  }

  function reimbursement(state, payer, key, q) {
    const lob = payer.lob;
    if (key === 'bev') return 75;
    const P = PRODUCTS[key];
    let amt;
    if (key === 'player') {
      const a = playerPaymentAsp(state, q);
      if (isMedicareType(lob)) amt = (a == null ? state.wac * (1 + CONFIG.preAspWacAddOn) : a * (1 + CONFIG.medicareAddOn)) * seqFactor();
      else if (lob === 'Medicaid') amt = a == null ? state.wac * (CONFIG.medicaidRateOfAsp - 0.03) : a * CONFIG.medicaidRateOfAsp;
      else amt = a == null ? state.wac * (payer.commPct - 0.03) : a * payer.commPct;
      return amt;
    }
    if (/biosimilar/.test(P.category)) {
      const rule = biosimPaymentRule(state, key, q);
      const base = rule.basis === 'WAC' ? P.wac0 || compAspAt(state, key, q) * 1.08 : rule.own;
      if (isMedicareType(lob)) return (rule.basis === 'WAC' ? base * (1 + rule.pct) : base + rule.pct * rule.ref) * seqFactor();
      if (lob === 'Medicaid') return base * CONFIG.medicaidRateOfAsp;
      return base * payer.commPct;
    }
    const base = compAspAt(state, key, q);
    if (isMedicareType(lob)) return base * (1 + CONFIG.medicareAddOn) * seqFactor();
    if (lob === 'Medicaid') return base * CONFIG.medicaidRateOfAsp;
    return base * payer.commPct;
  }

  function activeGpo(state, gid, q) { const c = state.gpo[gid]; return c && q >= c.startQ && q < c.startQ + c.term ? c : null; }
  function activeMso(state, mid, q) { const c = state.mso[mid]; return c && q >= c.startQ && q < c.startQ + c.term ? c : null; }
  function activePayer(state, pid, q) { const c = state.payerContracts[pid]; return c && q >= c.startQ && q < c.startQ + c.term ? c : null; }
  function msoTargetAt(c, q) { return Math.min(c.shareTarget, CONFIG.msoTargetRampStart + CONFIG.msoTargetRampStep * (q - c.startQ)); }
  function msoProtocolActive(state, mid, q) { return !!activeMso(state, mid, q) && !state.msoStatus[mid].protocolSuspended; }

  function tierFor(G, metric) { let t = 0; for (let i = 0; i < G.thresholds.length; i++) if (metric >= G.thresholds[i]) t = i; return t; }
  // GPO: invoice at tier-0 discount; quarter-end true-up to the tier actually attained THIS quarter.
  function gpoInvoiceDisc(state, gid, q) {
    const c = activeGpo(state, gid, q);
    if (!c) return 0;
    let d = GPO_LEVELS[c.level][0];
    if (state.flags.priceWarUntil >= q && q >= state.flags.priceWarStart) d += state.flags.priceWarExtra;
    return d;
  }
  function gpoExpectedTrueUp(state, gid, q) { // what clinics expect, based on last quarter's attainment
    const c = activeGpo(state, gid, q);
    if (!c) return 0;
    const prev = state.history[state.history.length - 1];
    const tier = prev && prev.gpoTierAttained && prev.gpoTierAttained[gid] != null ? prev.gpoTierAttained[gid] : 0;
    return GPO_LEVELS[c.level][tier] - GPO_LEVELS[c.level][0];
  }
  function msoExpectedRebate(state, mid, q) {
    const c = activeMso(state, mid, q);
    if (!c) return 0;
    const st = state.msoStatus[mid];
    return st.earnedLastQ === false ? 0 : c.rebate; // clinics expect payout unless target was missed last quarter
  }

  function compAcq(state, key, q) { if (key === 'bev') return 55; return compAspAt(state, key, q) * (1 - PRODUCTS[key].acqDisc); }

  function friction(state, payer, key, q, reimb) {
    let denial, days, admin;
    if (key === 'player') {
      const pre = q < state.flags.jcodeQ; const h = state.hub;
      denial = pre ? 0.14 * (1 - 0.2 * h) : 0.03 * (1 - 0.15 * h);
      if (pre && payer.lob === 'FFS') denial += 0.02;
      if (state.flags.frictionReliefUntil >= q) denial *= 0.5;
      days = pre ? 70 : 35; admin = (pre ? 40 : 10) * (1 - 0.2 * h);
    } else { denial = 0.03; days = 30; admin = 10; }
    return { denial, days, admin, cost: denial * 0.5 * reimb + reimb * 0.08 * days / 365 + admin };
  }

  function evidenceDone(state, k, q) { const e = state.evidence[k]; return !!(e && e.doneQ <= q); }
  function evidenceFlags(state, q) { return { interval: evidenceDone(state, 'interval', q), bcva: evidenceDone(state, 'bcva', q), h2h: evidenceDone(state, 'h2h', q), rwe: evidenceDone(state, 'rwe', q) }; }
  function priceIndex(state, q, rebate) {
    const rq = Math.floor((q - 1) / 4) * 4 + 1;
    const wac = state.wacHistory[rq] != null ? state.wacHistory[rq] : state.wac;
    const ref = (compAspAt(state, 'afl2', rq) * 8 + compAspAt(state, 'aflHD', rq) * 5.5) / 2;
    return (wac * (1 - (rebate || 0)) * 6) / ref;
  }
  function bevShortageOn(state, q) { return state.flags.bevShortageStart > 0 && q >= state.flags.bevShortageStart && q <= state.flags.bevShortageUntil; }

  function payerContext(state, payer, key, q) {
    const ctx = { evidence: evidenceFlags(state, q), bevShortage: bevShortageOn(state, q),
      payerSwitched: state.flags.payerSwitched && (payer.id === 'P1' || payer.id === 'P2') && q >= state.flags.payerSwitchQ,
      permanentJcode: q >= state.flags.jcodeQ };
    if (key === 'player') {
      const c = activePayer(state, payer.id, q);
      ctx.contracted = !!c; ctx.rebatePct = c ? c.rebate : 0;
      ctx.priceIndex = priceIndex(state, q, ctx.rebatePct);
    } else {
      const a = payer.archetype;
      ctx.contracted = (a === 'PERSP-02' && ['afl2', 'aflHD', 'bioA'].includes(key)) || (a === 'PERSP-01' && ['afl2', 'bioA'].includes(key)) || (a === 'PERSP-05' && key === 'bioA');
      ctx.sinceLaunch = q - launchQ(state, key) + 1;
    }
    return ctx;
  }
  function productDecision(state, payer, key, q) {
    const P = PRODUCTS[key];
    const quarterArg = key === 'player' ? q : Math.max(1, q - launchQ(state, key) + 1);
    return decide({ archetype: payer.archetype, lob: payer.lob }, { category: P.category, has_dme_indication: P.hasDME }, quarterArg, payerContext(state, payer, key, q));
  }

  // Probability that a NEW patient who is prescribed the product actually gets it (game estimate)
  function accessFactor(state, dec, key, q) {
    const hub = key === 'player' ? state.hub : 2;
    const paF = 0.80 + 0.04 * hub;
    const ev = key === 'player' ? evidenceFlags(state, q) : {};
    if (dec.status === 'not_dme_indicated') return dec.offlabel_prerequisite ? (bevShortageOn(state, q) ? state.flags.bevShortageAccess : 1.0) : 0;
    switch (dec.status) {
      case 'preferred_no_st': return dec.pa ? 0.95 + 0.0125 * hub : 1.0;
      case 'coding_review_only': return 1.0;
      case 'pa_only': return paF;
      case 'step_bev': {
        let ex = CONFIG.bcvaWaiverShare + (ev.bcva ? 0.12 : 0) + (ev.h2h ? 0.08 : 0) + (state.flags.guideline ? (ev.bcva ? 0.15 : 0.05) : 0);
        ex = Math.min(0.85, ex);
        return (ex + (1 - ex) * 0.25) * paF;
      }
      case 'step_aflibercept_any': return 0.50 * paF;
      case 'step_aflibercept_all': return 0.22 * paF;
      case 'launch_review': return 0.12 + 0.03 * hub;
      case 'exception_only': return 0.10 + 0.03 * hub;
      default: return 0.5;
    }
  }
  function churnRate(lob, dec) {
    if (!dec) return 0;
    if (dec.status === 'not_dme_indicated') return dec.offlabel_prerequisite ? 0 : 1;
    if (lob === 'Commercial') {
      if (dec.status === 'exception_only') return 0.10;
      if (dec.st === true) return 0.03;
    }
    return 0; // MA: ST only for new starts (365-day lookback) ⇒ established patients are never forced off; FFS: no UM
  }
  function repTerm(state, q) { return state.flags.repsBlockedQ === q ? 0 : 0.45 * Math.log(1 + state.reps / 60); }

  // ---------------------------------------------------------------------------
  // Budget (resource constraint). Opex = reps + hub (committed each quarter) + evidence + event spend.
  // ---------------------------------------------------------------------------
  function yearOf(q) { return Math.ceil(q / 4); }
  function committedQuarterly(reps, hub) { return reps * CONFIG.repCostPerQuarter + CONFIG.hubCost[hub]; }
  function budgetFree(state, repsOverride, hubOverride) {
    const q = state.quarter;
    const remainingQ = 4 - ((q - 1) % 4); // incl. current quarter
    const spent = state.budget.year === yearOf(q) ? state.budget.spent : 0;
    const committed = committedQuarterly(repsOverride != null ? repsOverride : state.reps, hubOverride != null ? hubOverride : state.hub) * remainingQ;
    return CONFIG.annualOpexBudget - spent - committed - (state.pendingSpend || 0);
  }
  function requireBudget(state, amount, what) {
    const free = budgetFree(state);
    if (amount > free + 1e-6) throw new Error(`资源不足：${what} 需 $${(amount / 1e6).toFixed(1)}M，本年度可用运营/研究预算仅剩 $${(Math.max(0, free) / 1e6).toFixed(1)}M`);
  }
  function spend(state, amt, why) { requireBudget(state, amt, why); state.pendingSpend = (state.pendingSpend || 0) + amt; }

  // ---------------------------------------------------------------------------
  // Actions (validated; every call is appended to state.actionLog)
  // ---------------------------------------------------------------------------
  function assertPlayable(state) { if (state.over) throw new Error('游戏已结束，不能再操作'); }
  const ACTIONS = {
    setPrice(state, { wac }) {
      assertPlayable(state);
      const q = state.quarter;
      if (![1, 5, 9].includes(q)) throw new Error('WAC 只能在每年 Q1（第 1、5、9 季）调整');
      wac = Number(wac);
      if (!Number.isFinite(wac) || wac < CONFIG.wacMin || wac > CONFIG.wacMax) throw new Error(`WAC 须在 $${CONFIG.wacMin}–$${CONFIG.wacMax}`);
      if (q > 1 && wac > (state.wacHistory[q - 4] != null ? state.wacHistory[q - 4] : state.wac) * (1 + CONFIG.wacMaxAnnualIncrease) + 1e-9) throw new Error('年度涨价不得超过 10%');
      if (q === 1) state.launchWac = wac;
      log(state, `WAC $${Math.round(state.wac)} → $${Math.round(wac)}`);
      state.wac = wac; state.lastPriceSetQ = q;
      return { ok: true };
    },
    signGpo(state, { gpo, level }) {
      assertPlayable(state);
      const G = GPOS.find(g => g.id === gpo);
      if (!G) throw new Error('未知 GPO：' + gpo);
      if (!GPO_LEVELS[level]) throw new Error('GPO 折扣档位须为 light / medium / deep');
      if (activeGpo(state, gpo, state.quarter)) throw new Error(G.name + ' 合同仍在有效期内，到期后才能续签');
      state.gpo[gpo] = { level, startQ: state.quarter, term: G.term };
      log(state, `签 ${G.name}（${level}：发票折扣 ${Math.round(GPO_LEVELS[level][0] * 100)}%，季末按实际达标补足至 ${GPO_LEVELS[level].map(x => Math.round(x * 100) + '%').join('/')}；${G.term} 季）`);
      return { ok: true };
    },
    signMso(state, { mso, rebate, shareTarget }) {
      assertPlayable(state);
      const M = MSOS.find(m => m.id === mso);
      if (!M) throw new Error('未知 MSO：' + mso);
      rebate = Number(rebate); if (rebate > 1) rebate /= 100;
      if (!Number.isFinite(rebate) || rebate < M.minRebate - 1e-9 || rebate > CONFIG.rebateMax) throw new Error(`${M.name} 份额返利须在 ${Math.round(M.minRebate * 100)}%–${CONFIG.rebateMax * 100}%`);
      shareTarget = shareTarget == null || shareTarget === '' ? CONFIG.msoShareTargetDefault : Number(shareTarget);
      if (shareTarget > 1) shareTarget /= 100;
      if (!Number.isFinite(shareTarget) || shareTarget < 0.10 || shareTarget > 0.60) throw new Error('MSO 份额目标须在 10%–60%');
      const cur = activeMso(state, mso, state.quarter);
      if (cur) {
        if (rebate <= cur.rebate) throw new Error('合同有效期内只能上调返利');
        cur.rebate = rebate; log(state, `${M.name} 返利上调至 ${Math.round(rebate * 100)}%`); return { ok: true };
      }
      state.mso[mso] = { rebate, shareTarget, startQ: state.quarter, term: M.term };
      state.msoStatus[mso] = { misses: 0, protocolSuspended: false, earnedLastQ: null };
      log(state, `与 ${M.name} 签份额合同：返利 ${Math.round(rebate * 100)}%，仅在集团内患者份额达到当季目标（8% 起每季 +4pt，封顶 ${Math.round(shareTarget * 100)}%）的季度兑现；换取协议首选（连续 2 季未达标则暂停）`);
      return { ok: true };
    },
    signPayer(state, { payer, rebate }) {
      assertPlayable(state);
      const P = PAYERS.find(p => p.id === payer);
      if (!P) throw new Error('未知 payer：' + payer);
      if (P.lob === 'FFS') throw new Error('传统 Medicare（MAC）不谈返利、不设优选，不能签约');
      rebate = Number(rebate); if (rebate > 1) rebate /= 100;
      if (!Number.isFinite(rebate) || rebate <= 0 || rebate > CONFIG.rebateMax) throw new Error('返利须在 0–40%');
      if (activePayer(state, payer, state.quarter)) throw new Error(P.name + ' 已有有效合同');
      state.payerContracts[payer] = { rebate, startQ: state.quarter, term: 8 };
      const thr = P.prefThreshold != null ? P.prefThreshold : (state.flags.payerSwitched ? P.switchThreshold : null);
      log(state, `与 ${P.name} 签医疗福利返利 ${Math.round(rebate * 100)}%（次要杠杆；` + (thr == null ? '该 payer 当前没有可达的优选门槛，签约不改变限制）' : `优选门槛 ${Math.round(thr * 100)}%${rebate + 1e-9 >= thr ? '，已达标' : '，未达标'}）`));
      return { ok: true };
    },
    invest(state, { type }) {
      assertPlayable(state);
      const E = EVIDENCE[type];
      if (!E) throw new Error('未知证据投资：' + type);
      if (state.evidence[type]) throw new Error('该证据项目已投资');
      if (state.quarter < E.minQ) throw new Error(`${E.name} 须上市第 ${E.minQ} 季后启动`);
      spend(state, E.cost, E.name);
      const doneQ = state.quarter + E.quarters;
      state.evidence[type] = { startQ: state.quarter, doneQ, cost: E.cost };
      log(state, `启动 ${E.name}：$${(E.cost / 1e6).toFixed(0)}M（本季计入预算），Q${doneQ} 起生效` + (doneQ > QUARTERS ? '（游戏结束前无法生效）' : ''));
      return { ok: true };
    },
    setHub(state, { level }) {
      assertPlayable(state);
      level = Number(level);
      if (![0, 1, 2, 3].includes(level)) throw new Error('报销支持中心等级须为 0–3');
      if (level > state.hub && budgetFree(state, null, level) < -1e-6) throw new Error('资源不足：本年度预算不够维持该报销中心等级');
      state.hub = level; return { ok: true };
    },
    setReps(state, { count }) {
      assertPlayable(state);
      count = Number(count);
      if (!Number.isInteger(count) || count < 0 || count > 250) throw new Error('代表人数须为 0–250 的整数');
      if (count > state.reps && budgetFree(state, count, null) < -1e-6) throw new Error('资源不足：本年度预算不够维持该代表规模');
      state.reps = count; return { ok: true };
    },
    resolveEvent(state, { option }) {
      assertPlayable(state);
      const ev = state.pendingEvent;
      if (!ev) throw new Error('当前没有待处理事件');
      const def = EVENT_DEFS[ev.id];
      const opt = def.options(state, ev).find(o => o.key === option);
      if (!opt) throw new Error('无效选项：' + option + '（可选 ' + def.options(state, ev).map(o => o.key).join('/') + '）');
      opt.apply(state, ev);
      state.eventLog.push({ q: state.quarter, id: ev.id, title: def.title(state, ev), choice: opt.key, label: opt.label });
      log(state, `事件「${def.title(state, ev)}」：${opt.label}`);
      state.pendingEvent = null;
      triggerEvents(state);
      return { ok: true };
    }
  };
  function act(state, type, params) {
    const fn = ACTIONS[type];
    if (!fn) throw new Error('未知操作：' + type);
    try {
      const r = fn(state, params || {});
      state.actionLog.push({ q: state.quarter, type, params: params || {}, result: 'ok' });
      return r;
    } catch (e) {
      if (!state.over && ACTIONS[type]) state.actionLog.push({ q: state.quarter, type, params: params || {}, result: 'rejected: ' + e.message });
      throw e;
    }
  }

  // ---------------------------------------------------------------------------
  // Events (8)
  // ---------------------------------------------------------------------------
  const EVENT_DEFS = {
    jcode_delay: {
      title: () => '永久 J-code 推迟一个季度',
      desc: (s) => `HCPCS 季度审核未赶上，永久 J-code 由 Q${s.flags.jcodeQ} 推迟到 Q${s.flags.jcodeQ + 1}；之前继续以未分类编码 + NDC + 发票申报。`,
      options: () => [
        { key: 'A', label: '加派报销专员（$2M，本季和下季拒付减半）', apply: (s) => { spend(s, 2e6, 'J-code 延迟应对'); s.flags.jcodeQ += 1; s.flags.frictionReliefUntil = s.quarter + 1; } },
        { key: 'B', label: '接受延迟', passive: true, apply: (s) => { s.flags.jcodeQ += 1; } }
      ]
    },
    bev_shortage: {
      title: () => '分装贝伐断供',
      desc: () => '主要 503B 分装供应商停产。以贝伐为第一步的 payer 需决定是否启用供应豁免。',
      options: () => [
        { key: 'A', label: '提交断供证明并资助快速 PA 通道（$3M）：豁免 3 季', apply: (s) => { spend(s, 3e6, '断供应对'); s.flags.bevShortageStart = s.quarter; s.flags.bevShortageUntil = s.quarter + 2; s.flags.bevShortageAccess = 0.4; } },
        { key: 'B', label: '不行动：payer 仅本季豁免', passive: true, apply: (s) => { s.flags.bevShortageStart = s.quarter; s.flags.bevShortageUntil = s.quarter; s.flags.bevShortageAccess = 0.6; } }
      ]
    },
    mso_merger: {
      title: () => '私募 MSO 合并扩张',
      desc: () => '顶峰眼科平台（私募）收购区域独立诊所，注射量份额 +5 pt，并重谈全集团首选协议。',
      options: (s) => [
        { key: 'A', label: activeMso(s, 'MSO3', s.quarter) ? '追加 3% 返利，纳入新并入诊所' : '立即与顶峰签约（返利 14%，份额目标 25%）', apply: (s2) => {
          s2.channelShare.MSO3 += 0.05; s2.channelShare.IND1 -= 0.03; s2.channelShare.IND2 -= 0.02;
          const cur = activeMso(s2, 'MSO3', s2.quarter);
          if (cur) cur.rebate = Math.min(CONFIG.rebateMax, cur.rebate + 0.03);
          else { s2.mso.MSO3 = { rebate: 0.14, shareTarget: CONFIG.msoShareTargetDefault, startQ: s2.quarter, term: 8 }; s2.msoStatus.MSO3 = { misses: 0, protocolSuspended: false, earnedLastQ: null }; }
        } },
        { key: 'B', label: '不跟进：顶峰与双靶点抗体签全集团首选', passive: true, apply: (s2) => {
          s2.channelShare.MSO3 += 0.05; s2.channelShare.IND1 -= 0.03; s2.channelShare.IND2 -= 0.02; s2.flags.compProtocol.MSO3 = 'bisp';
        } }
      ]
    },
    payer_switch: {
      title: () => '北岭健康改变首选',
      desc: () => '北岭健康（PERSP-01，商业 + MA）：DME 新启用者首选由分装贝伐改为指定 aflibercept（参照药 + 生物类似药 A）；其他品种改为须先用指定 aflibercept。指定优选名额开放竞标，门槛返利 15%。',
      options: () => [
        { key: 'A', label: '竞标：与北岭商业、MA 各签 15% 返利', apply: (s2) => {
          s2.flags.payerSwitched = true; s2.flags.payerSwitchQ = s2.quarter;
          for (const pid of ['P1', 'P2']) { const c = activePayer(s2, pid, s2.quarter); if (!c) s2.payerContracts[pid] = { rebate: 0.15, startQ: s2.quarter, term: 8 }; else c.rebate = Math.max(0.15, c.rebate); }
        } },
        { key: 'B', label: '不竞标', passive: true, apply: (s2) => { s2.flags.payerSwitched = true; s2.flags.payerSwitchQ = s2.quarter; } }
      ]
    },
    safety_signal: {
      title: (s, ev) => `竞品安全信号：${PRODUCTS[ev.target].name}`,
      desc: (s, ev) => `${PRODUCTS[ev.target].name} 出现眼内炎症病例聚集信号（虚构），新处方减少约 4 季。`,
      options: () => [
        { key: 'A', label: '按合规口径沟通公开安全数据（$1.5M）：+小幅偏好 4 季', apply: (s, ev) => { spend(s, 1.5e6, '安全沟通'); s.flags.safety = { target: ev.target, until: s.quarter + 3 }; s.flags.playerBonus = 0.10; s.flags.playerBonusUntil = s.quarter + 3; } },
        { key: 'B', label: '不主动提及', passive: true, apply: (s, ev) => { s.flags.safety = { target: ev.target, until: s.quarter + 3 }; } },
        { key: 'C', label: '激进对比推广（40% 概率合规警告：本季代表效果归零）', apply: (s, ev) => {
          s.flags.safety = { target: ev.target, until: s.quarter + 3 };
          if (rng(s.seed, s.quarter, 'complianceC', 0) < 0.4) { s.flags.repsBlockedQ = s.quarter; s.flags.satPenalty += 3; log(s, '合规警告：本季代表效果归零，满意度 −3'); }
          else { s.flags.playerBonus = 0.20; s.flags.playerBonusUntil = s.quarter + 3; }
        } }
      ]
    },
    guideline: {
      title: () => '专业指南更新',
      desc: (s) => '指南：BCVA ≤20/50 患者可直接选用长效抗 VEGF。贝伐优先的 payer 扩大该类豁免' + (evidenceDone(s, 'bcva', s.quarter) ? '（你已有 BCVA 亚组数据，扩大更多）。' : '（你没有 BCVA 亚组数据，扩大有限）。'),
      options: () => [
        { key: 'A', label: '资助独立继续教育（$4M）：满意度 +5', apply: (s) => { spend(s, 4e6, '继续教育'); s.flags.guideline = true; for (const c of CHANNELS) s.satisfaction[c.id] = Math.min(100, s.satisfaction[c.id] + 5); } },
        { key: 'B', label: '不资助', passive: true, apply: (s) => { s.flags.guideline = true; } }
      ]
    },
    biosim_price_war: {
      title: () => 'aflibercept 生物类似药 C 上市引发价格战',
      desc: () => '生物类似药 C 低价上市并给 GPO 额外折扣；参照药与生物类似药 ASP 再降约 5%。',
      options: () => [
        { key: 'A', label: '跟进：现有 GPO 合同发票折扣临时 +3%（2 季，进入 ASP）', apply: (s) => { s.flags.priceWarStart = s.quarter; s.flags.priceWarUntil = s.quarter + 1; s.flags.priceWarExtra = 0.03; } },
        { key: 'B', label: '坚守价格', passive: true, apply: (s) => { s.flags.priceWarStart = s.quarter; s.flags.priceWarUntil = s.quarter + 1; s.flags.priceWarExtra = 0; } }
      ]
    },
    asp_complaint: {
      title: () => 'ASP 下滑引发诊所抱怨',
      desc: () => '远澈 Medicare 支付环比下滑 ≥7%（或每针利润 <$40），诊所协会公开抱怨。',
      options: () => [
        { key: 'A', label: '把所有有效 GPO 合同降为 light（2 季后 ASP 回升）', apply: (s) => { for (const g of Object.keys(s.gpo)) if (activeGpo(s, g, s.quarter)) s.gpo[g].level = 'light'; } },
        { key: 'B', label: '报销中心升到 3 级（受预算约束）', apply: (s) => { if (budgetFree(s, null, 3) < 0) throw new Error('资源不足：无法升到 3 级'); s.hub = 3; } },
        { key: 'C', label: '不处理：满意度 −10', passive: true, apply: (s) => { for (const c of CHANNELS) s.satisfaction[c.id] = Math.max(0, s.satisfaction[c.id] - 10); } }
      ]
    }
  };
  function triggerEvents(state) {
    if (state.pendingEvent || state.over) return;
    const q = state.quarter;
    if (!state.flags.aspComplaintDone && q >= 3) {
      const a = state.aspPay[q] != null ? state.aspPay[q] * (1 + CONFIG.medicareAddOn) : null;
      const b = state.aspPay[q - 1] != null ? state.aspPay[q - 1] * (1 + CONFIG.medicareAddOn) : (state.wacHistory[q - 1] || state.wac) * (1 + CONFIG.preAspWacAddOn);
      const prev = state.history[state.history.length - 1];
      if ((a != null && a < b * 0.93) || (prev && prev.playerUnits > 0 && prev.avgPlayerMargin < 40)) {
        state.flags.aspComplaintDone = true; state.pendingEvent = { id: 'asp_complaint', q }; log(state, '事件：ASP 下滑引发诊所抱怨'); return;
      }
    }
    const next = state.events.find(e => e.q === q && !e.done);
    if (next) { next.done = true; state.pendingEvent = { id: next.id, q, target: next.target }; log(state, '事件：' + EVENT_DEFS[next.id].title(state, state.pendingEvent)); }
  }
  function eventView(state) {
    const ev = state.pendingEvent; if (!ev) return null;
    const d = EVENT_DEFS[ev.id];
    return { id: ev.id, title: d.title(state, ev), desc: d.desc(state, ev), options: d.options(state, ev).map(o => ({ key: o.key, label: o.label, passive: !!o.passive })) };
  }

  // ---------------------------------------------------------------------------
  // Quarter simulation
  // ---------------------------------------------------------------------------
  function patientsOf(payer) { return payer.livesM * CONFIG.patientsPerMillionLives[payer.lob]; }
  function statusTable(state, q) {
    q = q || state.quarter;
    const o = {};
    for (const p of PAYERS) { o[p.id] = {}; for (const k of PRODUCT_KEYS) o[p.id][k] = isLaunched(state, k, q) ? productDecision(state, p, k, q) : null; }
    return o;
  }

  function simulateQuarter(state) {
    const q = state.quarter;
    state.wacHistory[q] = state.wac;
    const st = statusTable(state, q);
    const W = state.wac;
    const rec = {
      q, cal: calLabel(q), wac: W, aspPay: playerPaymentAsp(state, q), aspPaySourceQ: playerPaymentAsp(state, q) == null ? null : q - CONFIG.aspLagQuarters,
      cells: [], playerUnits: 0, playerPatients: 0, totalPatients: 0, totalUnits: 0, newPlayerPatients: 0,
      gross: 0, allowances: { promptPay: 0, gpoInvoiceDiscount: 0, gpoTrueUpRebate: 0, gpoAdminFee: 0, msoRebate: 0, payerRebate: 0, medicaidRebate: 0, distributionFee: 0, inflationRebate: 0 },
      net: 0, spend: {}, gpoMetric: {}, gpoTierAttained: {}, msoAttainment: {}, statuses: {}, noStPatients: 0, noStBreakdown: { planNoSt: 0, continuation: 0, waiver: 0 },
      marginSum: 0, marginUnits: 0, frictionSum: 0, denialSum: 0, payerUnits: {}, channelPlayerShare: {}, biosimRules: {}
    };
    for (const p of PAYERS) rec.statuses[p.id] = st[p.id].player ? st[p.id].player.status : null;
    for (const k of ['bioA', 'bioB', 'bioC', 'raniBio']) if (isLaunched(state, k, q)) rec.biosimRules[k] = biosimPaymentRule(state, k, q);
    const noise = {};
    for (const k of ['afl2', 'aflHD', 'bisp', 'bioA', 'bioB', 'bioC', 'rani']) noise[k] = (rng(state.seed, q, 'noise:' + k, 0) - 0.5) * 0.3;

    // pass 1: shares (clinics decide on EXPECTED net acquisition cost)
    const cellData = [];
    for (const ch of CHANNELS) {
      const invDisc = gpoInvoiceDisc(state, ch.gpo, q);
      const expAcq = W * (1 - CONFIG.promptPay) * (1 - invDisc - gpoExpectedTrueUp(state, ch.gpo, q)) - (ch.mso ? W * msoExpectedRebate(state, ch.mso, q) : 0);
      for (const payer of PAYERS) {
        const key = payer.id + '|' + ch.id;
        const shares = state.shares[key];
        const nPat = patientsOf(payer) * state.channelShare[ch.id];
        const util = {}, acc = {};
        let reimbP = 0, frP = null;
        for (const k of PRODUCT_KEYS) {
          if (!isLaunched(state, k, q)) { acc[k] = 0; continue; }
          const dec = st[payer.id][k];
          acc[k] = accessFactor(state, dec, k, q);
          const reimb = reimbursement(state, payer, k, q);
          const acq = k === 'player' ? expAcq : compAcq(state, k, q);
          const fr = friction(state, payer, k, q, reimb);
          if (k === 'player') { reimbP = reimb; frP = fr; }
          let u = PRODUCTS[k].clin + CONFIG.marginUtilPerDollar * (reimb - acq - fr.cost);
          if (dec.status === 'preferred_no_st') u += 0.25;
          if (k === 'player') {
            const ev = evidenceFlags(state, q);
            for (const e of Object.keys(EVIDENCE)) if (ev[e]) u += EVIDENCE[e].clin;
            u += repTerm(state, q) + 0.6 * (state.satisfaction[ch.id] - 50) / 50;
            if (ch.mso && msoProtocolActive(state, ch.mso, q)) u += 1.0;
            if (state.flags.playerBonusUntil >= q) u += state.flags.playerBonus;
          } else {
            u += k === 'bev' ? 0 : 0.5 * Math.log(1 + 80 / 60);
            if (ch.mso && msoProtocolActive(state, ch.mso, q) && k !== 'bev') u -= 0.3;
            if (ch.mso && state.flags.compProtocol[ch.mso] === k) u += 0.7;
            if (state.flags.safety && state.flags.safety.target === k && q <= state.flags.safety.until) u -= 0.35;
            u += noise[k] || 0;
          }
          util[k] = u;
        }
        let denom = 0; const w = {};
        for (const k of PRODUCT_KEYS) { w[k] = acc[k] > 0 ? acc[k] * Math.exp(util[k]) : 0; denom += w[k]; }
        const newShares = {}; let kept = 0; const retained = {};
        for (const k of PRODUCT_KEYS) {
          const r = (shares[k] || 0) * CONFIG.retention * (1 - churnRate(payer.lob, st[payer.id][k]));
          newShares[k] = r; retained[k] = r; kept += r;
        }
        const flow = 1 - kept;
        for (const k of PRODUCT_KEYS) newShares[k] += flow * (denom > 0 ? w[k] / denom : 0);
        const newPlayer = flow * (denom > 0 ? w.player / denom : 0) * nPat;
        state.shares[key] = newShares;
        const pPat = newShares.player * nPat;
        const units = pPat * PRODUCTS.player.inj + newPlayer * (CONFIG.newStartLoadingInjections - PRODUCTS.player.inj);
        let cellTotalUnits = units;
        for (const k of PRODUCT_KEYS) if (k !== 'player') cellTotalUnits += (newShares[k] || 0) * nPat * PRODUCTS[k].inj;
        rec.totalUnits += cellTotalUnits;
        // no-ST numerator (patients who can be on/start the player drug without ST this quarter)
        const pd = st[payer.id].player;
        if (pd && NO_ST_STATUSES.includes(pd.status)) { rec.noStPatients += nPat; rec.noStBreakdown.planNoSt += nPat; }
        else if (pd && STEP_STATUSES.includes(pd.status)) {
          const contPat = retained.player * nPat; // established users: MA lookback / commercial continuation exception
          const waiverPat = pd.status === 'step_bev' ? (nPat - contPat) * (bevShortageOn(state, q) ? 1 : CONFIG.bcvaWaiverShare) : 0;
          rec.noStPatients += contPat + waiverPat; rec.noStBreakdown.continuation += contPat; rec.noStBreakdown.waiver += waiverPat;
        } else if (pd && (pd.status === 'launch_review' || pd.status === 'exception_only')) {
          const contPat = retained.player * nPat; rec.noStPatients += contPat; rec.noStBreakdown.continuation += contPat;
        }
        cellData.push({ ch, payer, nPat, pPat, units, newPlayer, reimb: reimbP, fr: frP, invDisc });
      }
    }
    // pass 2: actual attainment → GPO true-up tier, MSO rebate earned (this quarter)
    const gpoMember = { GPO1: 0, GPO2: 0 }, gpoPlayer = { GPO1: 0, GPO2: 0 }, gpoUnits = { GPO1: 0, GPO2: 0 };
    const chPat = {}, chPlayer = {};
    for (const c of cellData) {
      gpoMember[c.ch.gpo] += c.nPat; gpoPlayer[c.ch.gpo] += c.pPat; gpoUnits[c.ch.gpo] += c.units;
      chPat[c.ch.id] = (chPat[c.ch.id] || 0) + c.nPat; chPlayer[c.ch.id] = (chPlayer[c.ch.id] || 0) + c.pPat;
    }
    rec.gpoMetric.GPO1 = gpoMember.GPO1 ? gpoPlayer.GPO1 / gpoMember.GPO1 : 0;
    rec.gpoMetric.GPO2 = gpoUnits.GPO2;
    const trueUp = {};
    for (const G of GPOS) {
      const c = activeGpo(state, G.id, q);
      const t = c ? tierFor(G, rec.gpoMetric[G.id]) : null;
      rec.gpoTierAttained[G.id] = t;
      trueUp[G.id] = c ? GPO_LEVELS[c.level][t] - GPO_LEVELS[c.level][0] : 0;
    }
    const msoEarned = {};
    for (const ch of CHANNELS) {
      rec.channelPlayerShare[ch.id] = chPat[ch.id] ? chPlayer[ch.id] / chPat[ch.id] : 0;
      if (!ch.mso) continue;
      const c = activeMso(state, ch.mso, q);
      if (!c) { rec.msoAttainment[ch.mso] = null; continue; }
      const tgt = msoTargetAt(c, q);
      const met = rec.channelPlayerShare[ch.id] >= tgt - 1e-12;
      msoEarned[ch.mso] = met ? c.rebate : 0;
      const ms = state.msoStatus[ch.mso];
      ms.earnedLastQ = met; ms.misses = met ? 0 : ms.misses + 1;
      if (ms.misses >= 2 && !ms.protocolSuspended) { ms.protocolSuspended = true; log(state, `${ch.mso} 连续 2 季未达份额目标：协议首选暂停`); }
      if (met && ms.protocolSuspended) { ms.protocolSuspended = false; log(state, `${ch.mso} 重新达标：协议首选恢复`); }
      rec.msoAttainment[ch.mso] = { share: round2(rec.channelPlayerShare[ch.id] * 100), target: round2(tgt * 100), met, contractRebate: c.rebate, rebate: met ? c.rebate : 0 };
    }
    // pass 3: realized economics
    let maxDisc = 0, medicaidUnits = 0, medicareUnits = 0, aspConcAmt = 0, aspUnits = 0;
    const a = rec.allowances;
    for (const c of cellData) {
      const tu = trueUp[c.ch.gpo];
      const mreb = c.ch.mso ? (msoEarned[c.ch.mso] || 0) : 0;
      const acq = W * (1 - CONFIG.promptPay) * (1 - c.invDisc - tu) - W * mreb; // realized net acquisition cost
      maxDisc = Math.max(maxDisc, 1 - acq / W);
      const u = c.units;
      rec.playerPatients += c.pPat; rec.totalPatients += c.nPat; rec.newPlayerPatients += c.newPlayer;
      rec.payerUnits[c.payer.id] = (rec.payerUnits[c.payer.id] || 0) + u;
      const margin = c.reimb - acq;
      if (u > 0) { rec.marginSum += margin * u; rec.marginUnits += u; rec.frictionSum += c.fr.cost * u; rec.denialSum += c.fr.denial * u; }
      const ppd = W * CONFIG.promptPay * u;
      const gInv = W * (1 - CONFIG.promptPay) * c.invDisc * u;
      const gTu = W * (1 - CONFIG.promptPay) * tu * u;
      const gFee = activeGpo(state, c.ch.gpo, q) ? W * CONFIG.gpoAdminFee * u : 0;
      const mR = W * mreb * u;
      const pc = activePayer(state, c.payer.id, q);
      const pR = pc ? W * pc.rebate * u : 0;
      const dist = W * CONFIG.distributionFee * u;
      a.promptPay += ppd; a.gpoInvoiceDiscount += gInv; a.gpoTrueUpRebate += gTu; a.gpoAdminFee += gFee; a.msoRebate += mR; a.payerRebate += pR; a.distributionFee += dist;
      rec.gross += W * u;
      aspConcAmt += ppd + gInv + gTu + mR + (CONFIG.payerRebateInAsp ? pR : 0); aspUnits += u;
      if (c.payer.lob === 'Medicaid') medicaidUnits += u;
      if (isMedicareType(c.payer.lob)) medicareUnits += u;
      rec.cells.push({ payer: c.payer.id, channel: c.ch.id, units: round2(u), reimb: round2(c.reimb), acq: round2(acq), margin: round2(c.reimb) - round2(acq), status: st[c.payer.id].player ? st[c.payer.id].player.status : null });
    }
    rec.playerUnits = rec.marginUnits;
    rec.medicaidRebatePct = Math.max(CONFIG.medicaidBasicRebate, maxDisc);
    a.medicaidRebate = W * rec.medicaidRebatePct * medicaidUnits;
    const aspSales = aspUnits > 0 ? W - aspConcAmt / aspUnits : null;
    state.aspSales[q] = { asp: aspSales, units: aspUnits };
    const payQ = q + CONFIG.aspLagQuarters;
    state.aspPay[payQ] = aspSales;
    state.aspLedger.push({ salesQ: q, salesCal: calLabel(q), aspSales: aspSales == null ? null : round2(aspSales), paymentQ: payQ, paymentCal: calLabel(payQ), inGame: payQ <= QUARTERS });
    rec.aspSales = aspSales;
    if (rec.aspPay != null) {
      if (state.inflationBenchmark == null) state.inflationBenchmark = { asp: rec.aspPay, q };
      const bench = state.inflationBenchmark.asp * Math.pow(1 + CONFIG.inflationRebateQuarterlyCpi, q - state.inflationBenchmark.q);
      a.inflationRebate = Math.max(0, rec.aspPay - bench) * medicareUnits;
    }
    rec.allowanceTotal = Object.values(a).reduce((x, y) => x + y, 0);
    rec.net = rec.gross - rec.allowanceTotal;
    // operating & research spend (separate from GTN)
    const sp = rec.spend;
    sp.reps = state.reps * CONFIG.repCostPerQuarter; sp.hub = CONFIG.hubCost[state.hub];
    sp.researchAndEvents = state.pendingSpend || 0; state.pendingSpend = 0;
    rec.spendTotal = sp.reps + sp.hub + sp.researchAndEvents;
    rec.contribution = rec.net - rec.spendTotal;
    if (state.budget.year !== yearOf(q)) state.budget = { year: yearOf(q), spent: 0 };
    state.budget.spent += rec.spendTotal;
    rec.budgetSpentYTD = state.budget.spent;
    // satisfaction
    const compMargin = avgCompMargin(state, q, st);
    for (const ch of CHANNELS) {
      const cm = rec.cells.filter(c => c.channel === ch.id);
      let uu = 0, ms = 0; for (const c of cm) { uu += c.units; ms += c.margin * c.units; }
      const pm = uu > 0 ? ms / uu : cm.reduce((s, c) => s + c.margin, 0) / Math.max(1, cm.length);
      const den = rec.marginUnits > 0 ? rec.denialSum / rec.marginUnits : 0.05;
      const target = clamp(40 + 0.10 * pm + 0.04 * (pm - compMargin) - 150 * den + 2 * state.hub + (ch.mso && msoProtocolActive(state, ch.mso, q) ? 5 : 0) - state.flags.satPenalty, 0, 100);
      state.satisfaction[ch.id] = round2(0.6 * state.satisfaction[ch.id] + 0.4 * target);
    }
    state.flags.satPenalty = 0;
    rec.avgPlayerMargin = rec.marginUnits > 0 ? rec.marginSum / rec.marginUnits : 0;
    rec.avgFriction = rec.marginUnits > 0 ? rec.frictionSum / rec.marginUnits : 0;
    rec.denialRate = rec.marginUnits > 0 ? rec.denialSum / rec.marginUnits : 0;
    rec.compMargin = compMargin;
    rec.share = rec.totalPatients ? rec.playerPatients / rec.totalPatients : 0;      // patient share
    rec.unitShare = rec.totalUnits ? rec.playerUnits / rec.totalUnits : 0;          // injection share
    rec.noStRatio = rec.totalPatients ? rec.noStPatients / rec.totalPatients : 0;
    rec.satisfaction = Object.assign({}, state.satisfaction);
    rec.avgSatisfaction = CHANNELS.reduce((s, c) => s + state.satisfaction[c.id] * state.channelShare[c.id], 0);
    const prodPat = {}; for (const k of PRODUCT_KEYS) prodPat[k] = 0;
    for (const payer of PAYERS) for (const ch of CHANNELS) { const n = patientsOf(payer) * state.channelShare[ch.id]; for (const k of PRODUCT_KEYS) prodPat[k] += (state.shares[payer.id + '|' + ch.id][k] || 0) * n; }
    rec.productShare = {}; for (const k of PRODUCT_KEYS) rec.productShare[k] = prodPat[k] / rec.totalPatients;
    return rec;
  }
  function avgCompMargin(state, q) {
    let s = 0, n = 0;
    for (const payer of PAYERS) for (const k of ['afl2', 'aflHD', 'bisp', 'bioA']) { if (!isLaunched(state, k, q)) continue; s += reimbursement(state, payer, k, q) - compAcq(state, k, q); n++; }
    return n ? s / n : 0;
  }

  function advance(state) {
    assertPlayable(state);
    if (state.pendingEvent) throw new Error('有未处理的事件，先处理事件再推进季度');
    const rec = simulateQuarter(state);
    state.history.push(rec);
    state.cum.gross += rec.gross; state.cum.net += rec.net; state.cum.spend += rec.spendTotal; state.cum.contribution += rec.contribution;
    state.actionLog.push({ q: rec.q, type: 'advance', params: {}, result: 'ok' });
    log(state, `Q${rec.q} 结算：患者份额 ${(rec.share * 100).toFixed(1)}%｜针数份额 ${(rec.unitShare * 100).toFixed(1)}%｜净收入 $${(rec.net / 1e6).toFixed(1)}M｜诊所每针利润 $${rec.avgPlayerMargin.toFixed(0)}`);
    if (state.channelShare.IND1 > 0.2) { state.channelShare.MSO3 += 0.004; state.channelShare.IND1 -= 0.002; state.channelShare.IND2 -= 0.002; }
    state.quarter += 1;
    if (state.quarter > QUARTERS) { state.over = true; state.final = finalScore(state); log(state, `游戏结束：综合得分 ${state.final.score.toFixed(1)}`); return rec; }
    for (const [k, e] of Object.entries(state.evidence)) if (e && e.doneQ === state.quarter) log(state, `${EVIDENCE[k].name} 生效`);
    if (state.quarter === state.flags.jcodeQ) log(state, '永久 J-code 生效');
    triggerEvents(state);
    return rec;
  }

  // ---------------------------------------------------------------------------
  // Scoring (unchanged formula; no-ST numerator now includes continuation + waivers)
  // ---------------------------------------------------------------------------
  function metrics(state) {
    const H = state.history; const n = H.length || 1;
    let mU = 0, mS = 0, aspS = 0, aspN = 0, nost = 0;
    for (const r of H) { mU += r.marginUnits; mS += r.marginSum; nost += r.noStRatio; if (r.aspPay != null) { aspS += r.aspPay; aspN++; } }
    const last = H[H.length - 1] || {};
    return {
      quartersPlayed: H.length, cumGross: state.cum.gross, cumNet: state.cum.net, cumSpend: state.cum.spend, cumContribution: state.cum.contribution,
      endShare: last.share || 0, endUnitShare: last.unitShare || 0, avgShare: H.reduce((s, r) => s + r.share, 0) / n,
      avgClinicMargin: mU > 0 ? mS / mU : 0, avgPaymentAsp: aspN ? aspS / aspN : null, aspQuarters: aspN, wacProxyQuarters: H.length - aspN,
      avgNoStRatio: nost / n, endNoStRatio: last.noStRatio || 0, endSatisfaction: last.avgSatisfaction || 0
    };
  }
  function finalScore(state) {
    const m = metrics(state); const c = (x) => clamp(x, 0, 1);
    const parts = { revenue: 40 * c(m.cumContribution / CONFIG.scoreRef.netContribution), share: 25 * c(m.endShare / CONFIG.scoreRef.share), margin: 15 * c((m.avgClinicMargin + 100) / 400), noSt: 20 * c(m.avgNoStRatio) };
    return { score: parts.revenue + parts.share + parts.margin + parts.noSt, parts, metrics: m };
  }

  // ---------------------------------------------------------------------------
  // Contract preview: "sign now" vs "status quo", current quarter → +2, truncated at Q12.
  // Same seed ⇒ same random path (counter RNG); events resolved by the same passive rule in both. Never mutates `state`.
  // ---------------------------------------------------------------------------
  function passiveKey(s) { const opts = EVENT_DEFS[s.pendingEvent.id].options(s, s.pendingEvent); return (opts.find(o => o.passive) || opts[0]).key; }
  function runScenario(s, lastQ) {
    const rows = [];
    while (!s.over && s.quarter <= lastQ) {
      let g = 0; while (s.pendingEvent && g++ < 10) act(s, 'resolveEvent', { option: passiveKey(s) });
      const r = advance(s);
      rows.push({ q: r.q, aspPay: r.aspPay, aspSalesThisQ: r.aspSales, clinicMargin: r.avgPlayerMargin, net: r.net, patientShare: r.share, unitShare: r.unitShare });
    }
    return rows;
  }
  function estimate(state, type, params) {
    const before = save(state);
    const lastQ = Math.min(QUARTERS, state.quarter + 2);
    const base = clone(state);
    const alt = clone(state);
    act(alt, type, params); // throws if illegal (nothing changed in `state`)
    const b = runScenario(base, lastQ), a = runScenario(alt, lastQ);
    const rows = a.map((r, i) => ({ q: r.q,
      statusQuo: b[i], signNow: r,
      delta: { aspPay: r.aspPay != null && b[i].aspPay != null ? r.aspPay - b[i].aspPay : null, clinicMargin: r.clinicMargin - b[i].clinicMargin, net: r.net - b[i].net, patientShare: r.patientShare - b[i].patientShare, unitShare: r.unitShare - b[i].unitShare } }));
    if (save(state) !== before) throw new Error('internal: estimate mutated state');
    return { fromQ: state.quarter, toQ: lastQ, rows, totalNetDelta: rows.reduce((s, r) => s + r.delta.net, 0),
      note: `比较“现在签”与“维持现状”，Q${state.quarter}–Q${lastQ}（截至 Q12）。两情景共用同一随机路径；事件一律取被动选项。存档不变。ASP 列为当季实际支付所用 ASP（来自两季前的成交）；本季让步要到 Q${state.quarter + 2} 才进入支付 ASP。` };
  }

  // ---------------------------------------------------------------------------
  // Fixed strategies (MAD2 §四). Frozen: WAC $2,400, 80 reps, hub level 1, no evidence investment.
  // Events: always the passive option (common rule). Contracts are the only difference.
  // ---------------------------------------------------------------------------
  function tryAct(s, type, p) { try { act(s, type, p); return true; } catch (e) { return false; } }
  const STRATEGIES = {
    none: { name: '①不签', quarter() {} },
    gpo: { name: '②仅全部可签 GPO 深档', quarter(s) { for (const g of GPOS) if (!activeGpo(s, g.id, s.quarter)) tryAct(s, 'signGpo', { gpo: g.id, level: 'deep' }); } },
    mixed: { name: '③中档 GPO＋可签 MSO 份额合同', quarter(s) {
      for (const g of GPOS) if (!activeGpo(s, g.id, s.quarter)) tryAct(s, 'signGpo', { gpo: g.id, level: 'medium' });
      for (const m of MSOS) if (!activeMso(s, m.id, s.quarter)) tryAct(s, 'signMso', { mso: m.id, rebate: m.minRebate, shareTarget: CONFIG.msoShareTargetDefault });
    } },
    payer: { name: '④仅向 Commercial payer 提供达门槛返利', quarter(s) {
      for (const p of PAYERS) {
        if (p.lob !== 'Commercial' || activePayer(s, p.id, s.quarter)) continue;
        const thr = p.prefThreshold != null ? p.prefThreshold : (s.flags.payerSwitched && s.quarter >= s.flags.payerSwitchQ ? p.switchThreshold : null);
        if (thr == null) { s.actionLog.push({ q: s.quarter, type: 'signPayer', params: { payer: p.id }, result: 'skipped: 无可达优选门槛' }); continue; }
        tryAct(s, 'signPayer', { payer: p.id, rebate: thr });
      }
    } }
  };
  const STRATEGY_ALIASES = { gpo_deep: 'gpo', mso_gpo: 'mixed', payer_rebate: 'payer' };
  function autoPlay(seed, strategyKey, opts) {
    const key = STRATEGY_ALIASES[strategyKey] || strategyKey;
    const S = STRATEGIES[key];
    if (!S) throw new Error('未知策略：' + strategyKey);
    const s = newGame(seed, Object.assign({ wac: 2400, reps: 80, hub: 1 }, opts || {}));
    while (!s.over) {
      S.quarter(s);
      let g = 0;
      while (s.pendingEvent && g++ < 10) { act(s, 'resolveEvent', { option: passiveKey(s) }); S.quarter(s); }
      advance(s);
    }
    return s;
  }

  function snapshot(state) {
    const q = Math.min(state.quarter, QUARTERS);
    const st = statusTable(state, q);
    return {
      quarter: state.quarter, cal: calLabel(q), year: Math.ceil(q / 4), qInYear: ((q - 1) % 4) + 1, over: state.over, seed: state.seed,
      wac: state.wac, canSetPrice: [1, 5, 9].includes(state.quarter) && !state.over, reps: state.reps, hub: state.hub,
      budgetFree: state.over ? 0 : budgetFree(state), budgetAnnual: CONFIG.annualOpexBudget,
      aspPay: playerPaymentAsp(state, q), aspBasis: playerPaymentAsp(state, q) == null ? 'WAC 代理（尚无公布 ASP）' : `ASP（Q${q - 2} 成交 → Q${q} 支付）`,
      jcode: q >= state.flags.jcodeQ ? '永久 J-code' : `临时/未分类编码（预计 Q${state.flags.jcodeQ} 获永久 J-code）`,
      payers: PAYERS.map(p => ({ id: p.id, name: p.name, lob: p.lob, archetype: p.archetype, livesM: p.livesM, patients: Math.round(patientsOf(p)),
        reimbursement: round2(reimbursement(state, p, 'player', q)), contract: activePayer(state, p.id, q), decision: st[p.id].player, statusLabel: st[p.id].player ? STATUS_LABEL[st[p.id].player.status] : '',
        prefThreshold: p.prefThreshold != null ? p.prefThreshold : (state.flags.payerSwitched ? p.switchThreshold : null) })),
      channels: CHANNELS.map(ch => {
        const inv = gpoInvoiceDisc(state, ch.gpo, q), tu = gpoExpectedTrueUp(state, ch.gpo, q), mr = ch.mso ? msoExpectedRebate(state, ch.mso, q) : 0;
        return { id: ch.id, name: ch.name, share: round2(state.channelShare[ch.id]), gpo: ch.gpo, mso: ch.mso, invoiceDisc: inv, expectedTrueUp: tu, expectedMsoRebate: mr,
          expAcq: round2(state.wac * (1 - CONFIG.promptPay) * (1 - inv - tu) - state.wac * mr), satisfaction: state.satisfaction[ch.id],
          msoContract: ch.mso ? activeMso(state, ch.mso, q) : null, msoStatus: ch.mso ? state.msoStatus[ch.mso] : null };
      }),
      gpos: GPOS.map(g => ({ id: g.id, name: g.name, basis: g.basis, thresholds: g.thresholds, contract: activeGpo(state, g.id, q) || null })),
      msos: MSOS.map(m => ({ id: m.id, name: m.name, minRebate: m.minRebate, pe: m.pe, contract: activeMso(state, m.id, q) || null, status: state.msoStatus[m.id], share: round2(state.channelShare[m.id]) })),
      evidence: Object.keys(EVIDENCE).map(k => ({ key: k, name: EVIDENCE[k].name, cost: EVIDENCE[k].cost, quarters: EVIDENCE[k].quarters, state: state.evidence[k] })),
      aspLedger: state.aspLedger.slice(), event: eventView(state), cum: state.cum, metrics: metrics(state), final: state.final || null,
      last: state.history[state.history.length - 1] || null
    };
  }

  return {
    VERSION, QUARTERS, CONFIG, PRODUCTS, PRODUCT_KEYS, PAYERS, GPOS, GPO_LEVELS, MSOS, CHANNELS, EVIDENCE,
    STATUSES, STATUS_LABEL, MAD1_STATUS_MAP, NO_ST_STATUSES, STEP_STATUSES, CATEGORY_ALIASES,
    EVENT_IDS: Object.keys(EVENT_DEFS), STRATEGIES: Object.fromEntries(Object.entries(STRATEGIES).map(([k, v]) => [k, v.name])),
    decide, newGame, save, load, act, advance, snapshot, metrics, finalScore, estimate, autoPlay, statusTable, eventView, calLabel,
    _internal: { msoTargetAt, churnRate, reimbursement, biosimPaymentRule, playerPaymentAsp, rng, priceIndex, simulateQuarter, evidenceScoreOf, budgetFree, productDecision, accessFactor, parseBcva }
  };
});
