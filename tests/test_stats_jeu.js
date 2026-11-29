// STATISTIQUES DE BOUT EN BOUT : de vraies parties jouées dans le jeu, puis la page Alcuno Stats nourrie avec ce que le jeu
// a écrit, et chaque chiffre vérifié (tableau Fréquentation, parties finies, modes, heures, onglet Public), puis l'affichage
// de chaque onglet de la page à 390 et 320 px de large (rien ne déborde, aucune erreur).
// - Téléphones A et C : Firebase entièrement simulé (pas de réseau) et heure du téléphone réglée à la main (retour dans
//   l'appli après 5 puis 31 min, le lendemain, minuit passé l'appli ouverte).
// - Téléphones D (hôte) et E : vraie partie en ligne sur la base de l'appli TEST ; seules leurs écritures de statistiques
//   (stats/, presence/, sante/) sont détournées vers la base simulée : rien n'arrive dans les vraies statistiques.
// La carte dorée est forcée (chance 1 au lieu de 1/12 ; jamais dans la première partie d'un téléphone, comme dans le jeu).
// ATTENTION : écrit une partie de test dans la base de l'appli TEST. Environ 3 min.
//   node tests/test_stats_jeu.js
//   node tests/test_stats_jeu.js sans-en-ligne   (sans les téléphones D et E : aucun réseau, lancé par GitHub)
//   CAPTURES=dossier node tests/test_stats_jeu.js   (captures de la page stats)
const http = require("http"), fs = require("fs"), path = require("path");
function charger(){
  for (const nom of ["playwright", "/opt/node22/lib/node_modules/playwright"]) { try { return require(nom); } catch (e) {} }
  console.error("Playwright est introuvable"); process.exit(2);
}
const { chromium } = charger();
const RACINE = path.join(__dirname, "..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml",
  ".json": "application/json", ".mp3": "audio/mpeg", ".webp": "image/webp", ".gif": "image/gif" };
const serveur = http.createServer((req, res) => {
  const chemin = path.join(RACINE, decodeURIComponent(req.url.split("?")[0]).replace(/^\/$/, "/index.html"));
  if (!chemin.startsWith(RACINE) || !fs.existsSync(chemin) || fs.statSync(chemin).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(chemin)] || "application/octet-stream" });
  // Carte dorée dans chaque partie où elle est permise (pour compter « en jeu » et « tirée »)
  if (chemin.endsWith(path.join("js", "plateau.js"))) {
    const code = fs.readFileSync(chemin, "utf8"), force = code.replace("const CHANCE_CARTE_DOREE = 1 / 12;", "const CHANCE_CARTE_DOREE = 1;");
    if (force === code) { console.error("CHANCE_CARTE_DOREE introuvable dans js/plateau.js"); process.exit(2); }
    res.end(force); return;
  }
  fs.createReadStream(chemin).pipe(res);
});
// (partie en ligne seulement sur la base de l'appli TEST : sur le dépôt du vrai jeu, elle écrirait dans la vraie base)
const BASE_TEST = /projectId:\s*"alcuno-test"/.test(fs.readFileSync(path.join(RACINE, "index.html"), "utf8"));
const AVEC_EN_LIGNE = BASE_TEST && !process.argv.includes("sans-en-ligne");
if (!BASE_TEST) console.log("(jeu branché sur la vraie base Firebase : partie en ligne sautée)");
let echecs = 0;
const verifier = (ok, msg) => { console.log((ok ? "OK    " : "ECHEC ") + msg); if (!ok) echecs++; };
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

// ===== Base simulée (côté test) : un arbre en mémoire, écrit par les téléphones =====
const arbre = {};
const morceaux = (c) => String(c).split("/").filter(Boolean);
const lire = (c) => morceaux(c).reduce((n, k) => (n === undefined || n === null ? undefined : n[k]), arbre);
const horodater = (v, t) => (v && typeof v === "object") ? (v[".sv"] === "timestamp" ? t : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, horodater(x, t)]))) : v;
const nettoyer = (o) => { for (const k of Object.keys(o)) { if (o[k] && typeof o[k] === "object") { nettoyer(o[k]); if (!Object.keys(o[k]).length) delete o[k]; } else if (o[k] === null) delete o[k]; } };
const poser = (c, v) => {
  const m = morceaux(c); const dernier = m.pop(); let n = arbre;
  for (const k of m) { if (!n[k] || typeof n[k] !== "object") n[k] = {}; n = n[k]; }
  if (v === null || v === undefined) delete n[dernier]; else n[dernier] = v;
  nettoyer(arbre);
};
const canon = (v) => JSON.stringify(v, (k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.keys(x).sort().reduce((o, c) => { o[c] = x[c]; return o; }, {}) : x);
const journal = [];
function operation(qui, op, chemin, valeur, t){
  if (op === "get") { const v = lire(chemin); return JSON.stringify(v === undefined ? null : v); }
  if (op === "set") { poser(chemin, horodater(JSON.parse(valeur), t)); journal.push(`${qui} set ${chemin}`); return true; }
  if (op === "update") { for (const [k, x] of Object.entries(JSON.parse(valeur))) poser(chemin + "/" + k, horodater(x, t)); journal.push(`${qui} update ${chemin}`); return true; }
  if (op === "cas") {
    const { avant, apres } = JSON.parse(valeur), v = lire(chemin);
    if (canon(v === undefined ? null : v) !== canon(avant)) return false;
    poser(chemin, horodater(apres, t)); journal.push(`${qui} +1 ${chemin}`); return true;
  }
  return true; // (onDisconnect : rien à faire ici)
}

// ===== Dans chaque téléphone, avant le jeu =====
// mode « simule » : tout Firebase est remplacé par la base simulée ; « detourne » : vrai Firebase, sauf stats/presence/sante
function preparerTelephone({ mode, heure }){
  // Heure du téléphone : décalage gardé dans le stockage local (il survit aux rechargements de la page)
  if (heure) {
    const D = Date; let decal = heure - D.now();
    try { const g = localStorage.getItem("__decalage_test"); if (g !== null) decal = Number(g); else localStorage.setItem("__decalage_test", String(decal)); } catch (e) {}
    const garder = () => { try { localStorage.setItem("__decalage_test", String(decal)); } catch (e) {} };
    function FauxDate(...a){ if (!new.target) return new D(D.now() + decal).toString(); return a.length ? new D(...a) : new D(D.now() + decal); }
    FauxDate.prototype = D.prototype; FauxDate.now = () => D.now() + decal; FauxDate.parse = D.parse; FauxDate.UTC = D.UTC;
    window.Date = FauxDate;
    window.__allerA = (t) => { decal = t - D.now(); garder(); };
    window.__avancer = (ms) => { decal += ms; garder(); };
  }
  // Appli en arrière-plan / revenue au premier plan, à la demande
  let vis = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => vis === "hidden" });
  window.__visibilite = (v) => { vis = v; document.dispatchEvent(new Event("visibilitychange")); };
  try { if (!localStorage.getItem("alcuno_tutoriel")) { localStorage.setItem("alcuno_tutoriel", "vu"); localStorage.setItem("alcuno_theme", "bordeaux"); } } catch (e) {}
  window.alert = (m) => (window.__alertes = window.__alertes || []).push(String(m)); window.confirm = () => true;

  const op = (o, chemin, valeur = "") => window.__fbStats(o, chemin, valeur, Date.now());
  const instant = (v, chemin) => ({ val: () => (v === null ? null : JSON.parse(JSON.stringify(v))), exists: () => v !== null, key: morceauxFin(chemin) });
  const morceauxFin = (c) => String(c).split("/").filter(Boolean).pop() || null;
  const faux = {
    ref: (c) => ({ __faux: String(c || "").replace(/^\/+|\/+$/g, "") }),
    set: (r, v) => op("set", r.__faux, JSON.stringify(v === undefined ? null : v)).then(() => {}),
    update: (r, v) => op("update", r.__faux, JSON.stringify(v)).then(() => {}),
    remove: (r) => op("set", r.__faux, "null").then(() => {}),
    get: (r) => op("get", r.__faux).then((t) => instant(JSON.parse(t), r.__faux)),
    transaction: async (r, fn) => {
      for (let i = 0; i < 100; i++) {
        const avant = JSON.parse(await op("get", r.__faux));
        const apres = fn(avant);
        if (apres === undefined) return { committed: false, snapshot: instant(avant, r.__faux) };
        if (await op("cas", r.__faux, JSON.stringify({ avant, apres }))) return { committed: true, snapshot: instant(apres, r.__faux) };
      }
      throw new Error("transaction simulée impossible");
    },
    onValue: (r, rappel) => { faux.get(r).then(rappel); return () => {}; },
    onDisconnect: (r) => ({ remove: () => op("deconnexion", r.__faux).then(() => {}), set: () => Promise.resolve(), update: () => Promise.resolve(), cancel: () => Promise.resolve() })
  };
  if (mode === "simule") {
    window.fbRef = (db, c) => faux.ref(c);
    window.fbSet = faux.set; window.fbUpdate = faux.update; window.fbRemove = faux.remove; window.fbGet = faux.get;
    window.fbRunTransaction = faux.transaction; window.fbOnValue = faux.onValue; window.fbOnChildAdded = () => () => {};
    window.fbOnDisconnect = faux.onDisconnect; window.fbServerTimestamp = () => ({ ".sv": "timestamp" });
    window.firebaseDB = { simule: true };
    return;
  }
  // (vrai Firebase : index.html range ses fonctions dans window.fb… puis pose window.firebaseDB en dernier)
  const ICI = /^\/?(stats|presence|sante)(\/|$)/;
  const estFaux = (r) => !!r && typeof r === "object" && "__faux" in r;
  let base;
  Object.defineProperty(window, "firebaseDB", { configurable: true, get: () => base, set: (db) => {
    const v = { ref: window.fbRef, set: window.fbSet, update: window.fbUpdate, remove: window.fbRemove, get: window.fbGet, tr: window.fbRunTransaction, onValue: window.fbOnValue, od: window.fbOnDisconnect };
    window.fbRef = (d, c) => (ICI.test(String(c || "")) ? faux.ref(c) : v.ref(d, c));
    window.fbSet = (r, x) => (estFaux(r) ? faux.set(r, x) : v.set(r, x));
    window.fbUpdate = (r, x) => (estFaux(r) ? faux.update(r, x) : v.update(r, x));
    window.fbRemove = (r) => (estFaux(r) ? faux.remove(r) : v.remove(r));
    window.fbGet = (r) => (estFaux(r) ? faux.get(r) : v.get(r));
    window.fbRunTransaction = (r, f, o) => (estFaux(r) ? faux.transaction(r, f) : v.tr(r, f, o));
    window.fbOnValue = (r, ...a) => (estFaux(r) ? faux.onValue(r, ...a) : v.onValue(r, ...a));
    window.fbOnDisconnect = (r) => (estFaux(r) ? faux.onDisconnect(r) : v.od(r));
    base = db;
  } });
}

// ===== Page de stats : modules Firebase simulés, nourris avec l'arbre écrit par les téléphones =====
const FAUX_APP = `export const initializeApp = () => ({});`;
const fauxBase = (donnees) => `
const arbre = window.__arbre = ${JSON.stringify(donnees)};
const lire = (chemin) => chemin.split("/").filter(Boolean).reduce((n, c) => (n === undefined || n === null ? undefined : n[c]), arbre);
const instantane = (chemin) => { const v = lire(chemin); return { val: () => (v === undefined ? null : JSON.parse(JSON.stringify(v))), exists: () => v !== undefined }; };
const abonnes = [];
export const getDatabase = () => ({});
export const ref = (db, chemin) => ({ chemin: chemin || "" });
export const onValue = (r, rappel) => { abonnes.push([r.chemin, rappel]); rappel(instantane(r.chemin)); return () => {}; };
export const get = async (r) => {
  if (!r.derniere) return instantane(r.chemin);
  const v = lire(r.chemin) || {}; const cles = Object.keys(v).sort(); const k = cles[cles.length - 1];
  return { val: () => (k ? { [k]: JSON.parse(JSON.stringify(v[k])) } : null) };
};
export const set = async () => {};
export const update = async () => {};
export const remove = async () => {};
export const runTransaction = async () => ({ committed: false });
export const query = (r) => ({ chemin: r.chemin, derniere: true });
export const orderByKey = () => ({});
export const limitToLast = () => ({});
export const serverTimestamp = () => ({ ".sv": "timestamp" });
`;
const FAUX_AUTH = `
const ecouteurs = []; const utilisateur = { uid: "UID-TEST-123" };
export const getAuth = () => ({});
export const onAuthStateChanged = (auth, rappel) => { ecouteurs.push(rappel); rappel(utilisateur); };
export const signInWithEmailAndPassword = async () => ({ user: utilisateur });
export const signOut = async () => {};
export class GoogleAuthProvider {}
export class OAuthProvider { constructor(id) { this.providerId = id; } credential(c) { return c; } }
export const signInWithCredential = async () => ({ user: utilisateur });
export const signInWithPopup = async () => ({ user: utilisateur });
`;

(async () => {
  await new Promise((r) => serveur.listen(0, r));
  const racine = `http://localhost:${serveur.address().port}`;
  const url = `${racine}/index.html?vraistats=1`;
  const exe = fs.existsSync("/opt/pw-browsers/chromium") ? { executablePath: "/opt/pw-browsers/chromium" } : {};
  const nav = await chromium.launch(exe);
  const robot = fs.readFileSync(path.join(__dirname, "joueur_auto.js"), "utf8")
    .replace('window.addEventListener("load", () => {', "window.__lancerRobot = () => {")
    .replace(/\}\);\s*\}\)\(\);\s*$/, "};\n})();");
  if (!robot.includes("window.__lancerRobot = () => {") || !/\};\n\}\)\(\);$/.test(robot)) throw new Error("tests/joueur_auto.js a changé : adapter le test");

  // Jours (heure UTC partout : téléphones et page de stats)
  const J0 = new Date().toISOString().slice(0, 10);
  const J1 = new Date(Date.parse(J0) + 86400000).toISOString().slice(0, 10);
  const T = (jour, h, m = 0) => Date.parse(`${jour}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`);
  const jourStat = (j) => (arbre.stats && arbre.stats.jours && arbre.stats.jours[j]) || {};
  const compteur = (j, nom) => Number(morceaux(nom).reduce((n, k) => (n && typeof n === "object" ? n[k] : undefined), jourStat(j)) || 0);
  const visiteurs = (j) => Object.keys(jourStat(j).visiteurs || {}).sort();
  const erreursPages = [];

  const telephone = async (nom, options) => {
    const ctx = await nav.newContext({ viewport: { width: 390, height: 780 }, timezoneId: "UTC", locale: "fr-FR", serviceWorkers: "block" });
    await ctx.exposeBinding("__fbStats", (source, o, chemin, valeur, t) => operation(nom, o, chemin, valeur, t));
    await ctx.route(/ipwho\.is|geojs\.io/, (r) => r.fulfill({ contentType: "application/json", headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ success: true, country_code: "FR", region: "Occitanie", city: "Toulouse", connection: { isp: "Orange S.A." } }) }));
    await ctx.addInitScript(preparerTelephone, options);
    if (options.premiereJouee) await ctx.addInitScript(() => { try { localStorage.setItem("alcuno_premiere_partie_jouee", "1"); } catch (e) {} });
    const p = await ctx.newPage();
    p.on("pageerror", (e) => erreursPages.push(`${nom} : ${e.message}`));
    const ouvrir = async () => {
      await p.waitForFunction(() => typeof idStats === "string" && !!window.firebaseDB && document.getElementById("btnModeClassique"), null, { timeout: 30000 });
      await attendre(1500);
    };
    await p.goto(url); await ouvrir();
    const id = await p.evaluate(() => idStats);
    return { nom, ctx, p, id, ouvrir, recharger: async () => { await p.reload(); await ouvrir(); } };
  };
  const lancerClassique = async (X, noms, cases = []) => {
    await X.p.evaluate(([noms, cases]) => {
      const pd = (el) => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      document.getElementById("btnModeClassique").click();
      cases.forEach((id) => { const c = document.getElementById(id); if (c && !c.checked) c.click(); });
      document.getElementById("btnContinuerOptions").click();
      for (const n of noms) { if (joueurs.includes(n)) continue; document.getElementById("nomJoueur").value = n; pd(document.getElementById("ajouterJoueur")); }
      pd(document.getElementById("jouer"));
    }, [noms, cases]);
    await X.p.waitForFunction(() => partieLancee && document.querySelectorAll("#plateau .Carte").length > 0, null, { timeout: 20000 });
    await attendre(1500);
  };
  const doreeTiree = (X) => X.p.evaluate(() => [...document.querySelectorAll("#plateau .Carte.retournee")].some((c) => faceDeCarte(c) === "carte_doree"));
  const visibilite = async (X, v) => { await X.p.evaluate((v) => window.__visibilite(v), v); await attendre(800); };
  let doreesTirees = 0, minutes = 0, code = null;

  try {
    // ---------- Téléphone A : ouvert le soir de J0 ----------
    const A = await telephone("A", { mode: "simule", heure: T(J0, 20), premiereJouee: true });
    const fiche = (arbre.stats && arbre.stats.appareils && arbre.stats.appareils[A.id]) || {};
    verifier(compteur(J0, "visites") === 1 && visiteurs(J0).join() === A.id && fiche.os && fiche.version && typeof fiche.vu === "number" && fiche.pays === "FR",
      `ouverture : 1 visite, 1 visiteur, fiche de l'appareil (visites ${compteur(J0, "visites")}, fiche ${JSON.stringify(fiche)})`);

    // Rechargement (changement de thème, de langue, mise à jour…) : la même visite continue
    await A.recharger();
    verifier(compteur(J0, "visites") === 1, `page rechargée aussitôt : toujours 1 visite (${compteur(J0, "visites")})`);

    // Partie classique complète jouée par le robot (3 joueurs), avec la carte dorée
    await A.p.evaluate((code) => { window.__erreurs = []; (0, eval)(code); window.__lancerRobot(); }, robot);
    await A.p.waitForSelector("#rapport", { timeout: 280000, state: "attached" });
    const rapport = JSON.parse((await A.p.evaluate(() => document.getElementById("rapport").textContent)).replace("RAPPORT_DEBUT\n", "").replace("\nRAPPORT_FIN", ""));
    await attendre(1500);
    if (await doreeTiree(A)) doreesTirees++;
    minutes = compteur(J0, "minutes");
    verifier(rapport.fin === "ok" && compteur(J0, "parties") === 1 && compteur(J0, "finies") === 1 && compteur(J0, "joueurs") === 3 && minutes >= 1 &&
      compteur(J0, "heures/20") === 1 && compteur(J0, "doreesEnJeu") === 1 && compteur(J0, "doreesTirees") === doreesTirees && !jourStat(J0).modes &&
      arbre.stats.appareils[A.id].joue === true,
      `partie finie : 1 lancée, 1 finie, 3 joueurs, ${minutes} min, à 20 h, carte dorée en jeu 1 et tirée ${doreesTirees}, « joue » (${JSON.stringify(jourStat(J0))})`);
    await A.p.evaluate(() => allerAccueil()); await attendre(1000);

    // Partie hot sur la télé : une carte retournée, page rechargée en pleine partie et partie reprise, puis abandonnée
    await lancerClassique(A, ["Tris", "Ylana"], ["optionModeHot"]);
    await A.p.evaluate(() => relierTele(genererCodeTele())); await attendre(800);
    // (une carte retournée : la partie est gardée en mémoire, donc reprenable ; une annonce ouverte se ferme d'abord au tap)
    for (let i = 0; i < 30 && !(await A.p.evaluate(() => sauvegardeClassique && sauvegardeClassique.actions.length > 0)); i++) {
      await A.p.evaluate(() => {
        const o = document.getElementById("overlayRegleUnique");
        if (o && !o.querySelector(".bloc-hot-btn")) o.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        else { const c = document.querySelector("#plateau .Carte:not(.retournee)"); if (c) c.click(); }
      });
      await attendre(500);
    }
    await attendre(1500);
    if (await doreeTiree(A)) doreesTirees++;
    const avantReprise = { parties: compteur(J0, "parties"), hot: compteur(J0, "modes/hot"), tele: compteur(J0, "modes/tele"), dorees: compteur(J0, "doreesEnJeu"), heures: compteur(J0, "heures/20") };
    verifier(avantReprise.parties === 2 && avantReprise.hot === 1 && avantReprise.tele === 1 && avantReprise.dorees === 2 && avantReprise.heures === 2,
      `partie hot sur la télé : 2 lancées, hot 1, télé 1, carte dorée en jeu 2 (${JSON.stringify(avantReprise)})`);
    await A.recharger();
    await A.p.waitForFunction(() => document.getElementById("ecranReprise").style.display !== "none", null, { timeout: 10000 });
    await A.p.click("#btnRepriseOui");
    await A.p.waitForFunction(() => partieLancee && !rattrapageEnCours, null, { timeout: 30000 }); await attendre(2500);
    const apresReprise = { parties: compteur(J0, "parties"), hot: compteur(J0, "modes/hot"), tele: compteur(J0, "modes/tele"), dorees: compteur(J0, "doreesEnJeu"), heures: compteur(J0, "heures/20"), visites: compteur(J0, "visites"), tirees: compteur(J0, "doreesTirees") };
    verifier(apresReprise.parties === 2 && apresReprise.hot === 1 && apresReprise.tele === 1 && apresReprise.dorees === 2 && apresReprise.heures === 2 && apresReprise.visites === 1 && apresReprise.tirees === doreesTirees,
      `partie reprise après rechargement (télé reliée en silence) : rien de compté deux fois (${JSON.stringify(apresReprise)})`);
    await A.p.evaluate(() => { arreterTele(); allerAccueil(); }); await attendre(1000);

    // Retour dans l'appli : après 5 min, la même visite ; après 31 min, une nouvelle
    await visibilite(A, "hidden"); await A.p.evaluate(() => window.__avancer(5 * 60000)); await visibilite(A, "visible");
    const apres5 = compteur(J0, "visites");
    await visibilite(A, "hidden"); await A.p.evaluate(() => window.__avancer(31 * 60000)); await visibilite(A, "visible");
    const apres31 = compteur(J0, "visites");
    await A.recharger();
    const apresRecharge = compteur(J0, "visites");
    verifier(apres5 === 1 && apres31 === 2 && apresRecharge === 2 && visiteurs(J0).length === 1,
      `retour dans l'appli : après 5 min ${apres5} visite, après 31 min ${apres31}, page rechargée ensuite ${apresRecharge} (attendu 1, 2, 2), 1 visiteur`);

    // Le lendemain matin : nouvelle visite, ce jour-là
    await visibilite(A, "hidden"); await A.p.evaluate((t) => window.__allerA(t), T(J1, 10)); await visibilite(A, "visible");
    verifier(compteur(J1, "visites") === 1 && visiteurs(J1).join() === A.id && compteur(J0, "visites") === 2,
      `le lendemain : 1 visite et 1 visiteur ce jour-là (${compteur(J1, "visites")}, ${visiteurs(J1).length}), la veille inchangée`);
    await A.ctx.close();

    // ---------- Téléphone C : ouvert à 23 h 58, partie lancée à 0 h 03 sans avoir quitté l'appli ----------
    const C = await telephone("C", { mode: "simule", heure: T(J0, 23, 58) });
    await C.p.evaluate((t) => window.__allerA(t), T(J1, 0, 3));
    await lancerClassique(C, ["Tom", "Lea"]);
    verifier(compteur(J0, "visites") === 3 && visiteurs(J0).length === 2 && compteur(J1, "visites") === 2 && visiteurs(J1).includes(C.id) &&
      compteur(J1, "parties") === 1 && compteur(J1, "heures/00") === 1 && !compteur(J1, "doreesEnJeu"),
      `minuit passé l'appli ouverte : la partie compte une visite et un visiteur le nouveau jour (J0 ${compteur(J0, "visites")} visites, J1 ${compteur(J1, "visites")} visites, ${visiteurs(J1).length} visiteurs, ${compteur(J1, "parties")} partie à 0 h, pas de carte dorée dans la 1re partie)`);
    await C.ctx.close();

    // ---------- Téléphones D (hôte) et E : vraie partie en ligne (base de l'appli TEST) ----------
    if (AVEC_EN_LIGNE) {
      const heureEnLigne = String(new Date().getUTCHours()).padStart(2, "0");
      const D = await telephone("D", { mode: "detourne", premiereJouee: true }), E = await telephone("E", { mode: "detourne" });
      await D.p.evaluate(() => { document.getElementById("btnModeEnLigne").click(); document.getElementById("btnCreerPartie").click(); document.getElementById("pseudoCreateur").value = "TestD"; document.getElementById("validerCreation").click(); });
      await attendre(1500); await D.p.evaluate(() => { const c = document.getElementById("btnContinuerOptions"); if (c && c.getClientRects().length) c.click(); });
      await D.p.waitForFunction(() => document.getElementById("codePartieAffiche").innerText.includes(":"), null, { timeout: 30000 });
      code = (await D.p.evaluate(() => document.getElementById("codePartieAffiche").innerText.split(": ")[1])).trim();
      console.log("Partie de test créée :", code);
      await E.p.evaluate((c) => { document.getElementById("btnModeEnLigne").click(); document.getElementById("btnRejoindrePartie").click(); document.getElementById("codeRejoindre").value = c; document.getElementById("pseudoRejoindre").value = "TestE"; document.getElementById("validerRejoindre").click(); }, code);
      await attendre(4000);
      await D.p.evaluate(() => document.getElementById("lancerPartieEnLigne").click());
      for (const X of [D, E]) await X.p.waitForFunction(() => partieLancee && document.querySelectorAll("#plateau .Carte").length > 0 && joueurs.length === 2, null, { timeout: 40000 });
      await attendre(3000);
      const enLigne = { lancees: compteur(J0, "partiesEnLigne"), dorees: compteur(J0, "doreesEnJeu"), visites: compteur(J0, "visites"), heure: compteur(J0, "heures/" + heureEnLigne),
        joue: [D, E].every((X) => arbre.stats.appareils[X.id] && arbre.stats.appareils[X.id].joue === true) };
      verifier(enLigne.lancees === 1 && enLigne.dorees === 3 && enLigne.visites === 5 && enLigne.heure === (heureEnLigne === "20" ? 3 : 1) && enLigne.joue,
        `partie en ligne lancée : 1 en ligne (comptée une seule fois pour 2 téléphones), carte dorée comptée par l'hôte seul, « joue » des deux (${JSON.stringify(enLigne)})`);
      // L'hôte recharge sa page en pleine partie et revient avec « Revenir » : la manche est rejouée chez lui
      await D.recharger();
      await D.p.evaluate(() => document.getElementById("btnModeEnLigne").click());
      await D.p.waitForFunction(() => document.getElementById("btnRevenirPartie").style.display !== "none", null, { timeout: 20000 });
      await D.p.evaluate(() => { document.getElementById("btnRevenirPartie").click(); document.getElementById("validerRevenir").click(); });
      await D.p.waitForFunction(() => partieLancee && !rattrapageEnCours && document.querySelectorAll("#plateau .Carte").length > 0, null, { timeout: 40000 });
      await attendre(3000);
      const revenu = { lancees: compteur(J0, "partiesEnLigne"), dorees: compteur(J0, "doreesEnJeu"), visites: compteur(J0, "visites") };
      verifier(revenu.lancees === 1 && revenu.dorees === 3 && revenu.visites === 5,
        `hôte revenu dans la partie après un rechargement : rien de compté deux fois (${JSON.stringify(revenu)})`);
      for (const X of [E, D]) { await X.p.evaluate(() => { try { quitterPartieEnLigne(); } catch (e) {} }).catch(() => {}); await attendre(500); await X.ctx.close(); }
    }
  } catch (e) {
    verifier(false, "scénario interrompu : " + (e && e.message ? e.message.split("\n")[0] : e));
  }
  verifier(erreursPages.length === 0, `aucune erreur dans les téléphones ${JSON.stringify(erreursPages.slice(0, 5))}`);
  if (process.env.JOURNAL) fs.writeFileSync(process.env.JOURNAL, journal.join("\n") + "\n\n" + JSON.stringify(arbre, null, 1));

  // ---------- Page Alcuno Stats, le lendemain à midi ----------
  const ouvrirStats = async (largeur) => {
    const ctx = await nav.newContext({ viewport: { width: largeur, height: 780 }, timezoneId: "UTC", locale: "fr-FR" });
    await ctx.addInitScript((heure) => {
      const D = Date, decal = heure - D.now();
      function FauxDate(...a){ if (!new.target) return new D(D.now() + decal).toString(); return a.length ? new D(...a) : new D(D.now() + decal); }
      FauxDate.prototype = D.prototype; FauxDate.now = () => D.now() + decal; FauxDate.parse = D.parse; FauxDate.UTC = D.UTC;
      window.Date = FauxDate;
    }, T(J1, 12));
    await ctx.route("**/firebase-app.js", (r) => r.fulfill({ contentType: "text/javascript", body: FAUX_APP }));
    await ctx.route("**/firebase-database.js", (r) => r.fulfill({ contentType: "text/javascript", body: fauxBase(arbre) }));
    await ctx.route("**/firebase-auth.js", (r) => r.fulfill({ contentType: "text/javascript", body: FAUX_AUTH }));
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    const s = await ctx.newPage();
    const erreurs = [];
    s.on("pageerror", (e) => erreurs.push(e.message));
    await s.goto(`${racine}/stats.html`);
    await s.waitForFunction(() => !document.getElementById("contenu").hidden && document.querySelectorAll("#tableau tr").length > 0, null, { timeout: 15000 });
    await attendre(800);
    return { ctx, s, erreurs };
  };
  const { ctx: ctxS, s, erreurs: erreursStats } = await ouvrirStats(390);
  const net = (t) => String(t).replace(/\s+/g, " ").trim();
  const tableau = await s.evaluate(() => Object.fromEntries([...document.querySelectorAll("#tableau tr")].map((tr) => [tr.cells[0].textContent, [...tr.cells].slice(1).map((c) => c.textContent)])));
  // Hier (J0) : A (2 visites, 2 parties, 2 cartes dorées en jeu) et C (1 visite) ; avec le mode en ligne, D et E en plus
  // (1 visite chacun, 1 partie en ligne, 1 carte dorée comptée par l'hôte). Aujourd'hui (J1) : A et C, 1 partie (C).
  const el = AVEC_EN_LIGNE ? 1 : 0, visJ0 = 3 + 2 * el, gensJ0 = 2 + 2 * el, lanJ0 = 2 + el, dorJ0 = 2 + el, lancees = lanJ0 + 1;
  const ligne = (auj, hier, sept, tout) => [auj, hier, sept, tout].map(String);
  const attendu = {
    "Visites": ligne(2, visJ0, visJ0 + 2, visJ0 + 2), "Visiteurs": ligne(2, gensJ0, gensJ0, gensJ0), "Installations": ligne(0, 0, 0, 0),
    "Parties lancées": ligne(1, lanJ0, lancees, lancees), "dont en ligne": ligne(0, el, el, el),
    "Carte dorée en jeu": ligne(0, dorJ0, dorJ0, dorJ0), "Carte dorée tirée": ligne(0, doreesTirees, doreesTirees, doreesTirees)
  };
  const part = `${Math.round(100 / lancees)} %`;
  for (const [titre, v] of Object.entries(attendu)) {
    verifier(JSON.stringify(tableau[titre]) === JSON.stringify(v), `stats, ${titre} (aujourd'hui, hier, 7 jours, total) : ${JSON.stringify(tableau[titre])} (attendu ${JSON.stringify(v)})`);
  }
  const deroule = await s.evaluate(() => ({ taux: document.getElementById("tauxFinies").textContent, joueurs: document.getElementById("moyJoueurs").textContent,
    duree: document.getElementById("moyDuree").textContent, legende: document.getElementById("legendeFinies").textContent,
    modes: Object.fromEntries([...document.querySelectorAll("#barresModes .barre")].map((b) => [b.querySelector(".nom").textContent, b.querySelector(".pc").textContent])),
    pointe: document.getElementById("heurePointe").textContent }));
  verifier(net(deroule.taux) === part && deroule.joueurs === "3,0" && net(deroule.duree) === `${minutes} min` &&
    net(deroule.legende) === `1 finie sur ${lancees} lancées, donc ${lancees - 1} abandonnées en route (sur 2 jours suivis).`,
    `stats, parties finies : ${net(deroule.taux)}, ${deroule.joueurs} joueurs, ${net(deroule.duree)}, « ${net(deroule.legende)} »`);
  verifier(net(deroule.modes["Mode hot 🔥"]) === part && net(deroule.modes["Sur la télé 📺"]) === part && net(deroule.modes["Mode PJ"]) === "0 %",
    `stats, modes : ${JSON.stringify(deroule.modes)}`);
  verifier(net(deroule.pointe) === "20h – 21h", `stats, heure de pointe : ${deroule.pointe}`);
  await s.click("#ongletPublic"); await attendre(500);
  const pub = await s.evaluate(() => ({ appareils: document.getElementById("pubAppareils").textContent, pays: document.getElementById("pubPays").textContent }));
  verifier(pub.appareils === String(2 + 2 * el) && pub.pays === "1", `stats, onglet Public : ${pub.appareils} appareils, ${pub.pays} pays`);

  // ---------- Affichage de chaque onglet, 390 et 320 px ----------
  const onglets = ["Stats", "Public", "Sante", "Pilotage", "Aide"];
  const controlerAffichage = async (page, largeur) => {
    const problemes = [];
    for (const o of onglets) {
      await page.click("#onglet" + o); await attendre(600);
      const r = await page.evaluate(() => {
        const vue = document.querySelector(".vue.actif");
        const large = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        // textes coupés : un élément visible qui sort à droite de l'écran
        // (sauf dans une zone qui défile ou coupe exprès ce qui dépasse)
        const dansZoneCoupee = (e) => { for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) { if (/auto|scroll|hidden|clip/.test(getComputedStyle(a).overflowX)) return true; } return false; };
        const dehors = [...(vue || document.body).querySelectorAll("*")].filter((e) => {
          const st = getComputedStyle(e); if (st.display === "none" || st.visibility === "hidden" || !e.getClientRects().length) return false;
          if (e.closest("svg") && e.tagName.toLowerCase() !== "svg") return false;
          if (dansZoneCoupee(e)) return false;
          const b = e.getBoundingClientRect(); return b.width > 0 && (b.right > innerWidth + 1 || b.left < -1);
        }).slice(0, 4).map((e) => (e.id ? "#" + e.id : e.tagName.toLowerCase() + "." + String(e.className).split(" ")[0]));
        return { large, dehors };
      });
      if (r.large > 0 || r.dehors.length) problemes.push(`${o} : ${r.large} px de trop, ${JSON.stringify(r.dehors)}`);
      if (process.env.CAPTURES) await page.screenshot({ path: path.join(process.env.CAPTURES, `stats_${largeur}_${o}.png`), fullPage: true });
    }
    return problemes;
  };
  const p390 = await controlerAffichage(s, 390);
  verifier(p390.length === 0, `affichage à 390 px, chaque onglet : rien ne dépasse ${JSON.stringify(p390)}`);
  const { ctx: ctx320, s: s320, erreurs: erreurs320 } = await ouvrirStats(320);
  const p320 = await controlerAffichage(s320, 320);
  verifier(p320.length === 0, `affichage à 320 px, chaque onglet : rien ne dépasse ${JSON.stringify(p320)}`);
  verifier(erreursStats.length === 0 && erreurs320.length === 0, `page de stats sans erreur ${JSON.stringify(erreursStats.concat(erreurs320).slice(0, 5))}`);
  await ctxS.close(); await ctx320.close();

  await nav.close(); serveur.close();
  console.log(echecs ? `\n${echecs} ÉCHEC(S)` : "\nTOUT EST OK");
  process.exit(echecs ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
