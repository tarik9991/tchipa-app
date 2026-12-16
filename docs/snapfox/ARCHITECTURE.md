# SnapFox — audit, architecture cible, plan V1

_16/12/2026. Document de travail : à mettre à jour à chaque jalon._

## 1. Audit de l'existant (ce que SnapFox peut reprendre de Tchipa)

| Brique | Où | État | Réutilisable pour SnapFox |
|---|---|---|---|
| Bulle flottante « fennec » (overlay + capture d'écran) | `android/app/src/main/kotlin/com/nearpay/app/FennecService.kt` (491 l.), `FennecPermissionActivity.kt`, canal `tchipa/fennec` dans `MainActivity.kt` | **En prod**, testée sur Motorola. `SYSTEM_ALERT_WINDOW` + `MediaProjection` (foreground service `mediaProjection`), glisser sur un article = capture d'une zone, tap = plein écran, renard animé (WebP) | Oui, presque tel quel (à déplacer dans le package SnapFox). Désactivée dans le build Play (`kPlayBuild`). |
| Écran d'activation guidé | `FennecSetupScreen` (`lib/main.dart` ~l. 3311) | En prod. Gère le blocage Android 13+ « paramètres restreints » des APK hors Play | Oui |
| Recherche photo → 1688 | `POST /shop/lens`, `/shop/lens/photo`, `GET /shop/lens/:id` (`backend/server.js` ~l. 3300-3480), tables `lens_produits`, `lens_recherches` ; `LensScreen` côté Flutter | En prod. TMAPI `convert_url` + `search/image`, 4-9 s, limites 15/h/IP et 400/j | Oui (le moteur). Le prix est calculé avec la formule Algérie, il faudra une formule SnapFox. |
| Fiche produit 1688 (variantes, poids, stock) | `buySheet()`, `sheetFromTmapi()`, table `shop_fiches` | En prod, cache 30 j, prix par variante | Oui pour les données. La traduction se fait en FR aujourd'hui, il faut l'EN. |
| Commande boutique Algérie | `shop_orders`, `shop_order_items`, statuts `payee → achetee → entrepot → expediee → livree / annulee` | En prod, payée avec le solde $ Tchipa | **Non** : statut au niveau commande seulement, pas de colis domestique, pas de QC, pas d'exceptions, devise $ wallet DZ |
| Page de sourcing pour l'agent Chine | `/achat/:id/:sig`, `/achats/:sig` (HMAC), variante chinoise via `enrichLine()` | En prod (agent par WhatsApp, bouton « 已购买 ») | Le principe (page bilingue zh/fr, lien signé, variante en chinois) sert de modèle pour l'interface opérateur |
| OCR / traduction de l'écran | — | **Absent** (ni ML Kit, ni traduction) | À créer |
| Ouverture de la fiche 1688 d'origine | `url1688()` côté serveur seulement | Lien affiché sur la page agent, pas dans l'app | À créer côté app |
| Paiement GBP/EUR (Stripe) | — | **Absent**. Tchipa n'a que le solde $ et l'USDT | À créer |
| Opérateurs Guangzhou (réception, photos QC, consolidation) | — | **Absent** | **Jalon 1 (fait)** côté API |
| Marque SnapFox | `~/snapfox` (animations du renard) ; domaines snapfox.uk / .co libres au 10/12 | Rien dans le code | — |

**Manques critiques avant une V1 UK :** paiement en GBP, modèle de commande avec exceptions et QC, interface opérateur, app en anglais séparée de Tchipa DZ, OCR et traduction, cadre TVA UK (voir §5).

## 2. Architecture cible

```
┌──────────── SnapFox app (Flutter, Android d'abord) ────────────┐
│  Recherche photo · fiche produit EN · panier · devis détaillé   │
│  Checkout Stripe (GBP/EUR/USD) · suivi commande · exceptions     │
│  Fennec (service Kotlin) : bulle · capture · OCR ML Kit (zh)     │
│      → « Trouver ce produit »  → /shop/lens (réutilisé)          │
│      → « Traduire l'écran »    → /sf/translate (glossaire + LLM) │
│      → « Ouvrir sur 1688 »     → app 1688 / m.1688.com, la bulle  │
│                                  reste au-dessus pour revenir     │
└───────────────────────────────┬─────────────────────────────────┘
                                │ HTTPS api.tchipa.co.uk (plus tard api.snapfox.uk → même VPS)
┌───────────────────────────────▼─────────────────────────────────┐
│ backend/server.js  (moteur 1688 commun : TMAPI, fiches, lens)    │
│ backend/snapfox.js (module séparé, monté par server.js)          │
│   /admin/snapfox/*  file d'achat 1688, exceptions, remboursements│
│   /sf/op/*          API opérateurs Guangzhou                     │
│   /sf/* (J3)        devis, commande client, webhook Stripe       │
│ orders.db : tables sf_* (aucune table Tchipa modifiée)           │
└───────────────────────────────┬─────────────────────────────────┘
                                │
     SnapFox Operator (page web mobile zh/en, J2) : scan du waybill → photos QC → validation
     → consolidation → poids/dimensions → n° de suivi international
```

**Pourquoi un module séparé et pas `shop_orders` :** clients, devises, chaîne logistique et statuts différents. Les mélanger casserait la boutique algérienne, qui est en prod. Les helpers 1688 (TMAPI, fiches, lens) restent partagés.

### 2.1 Modèle de données (implémenté, `backend/snapfox.js`)

- `sf_orders` : client (e-mail), devise, taux CNY figé, décomposition du prix (`goods`, `domestic`, `service`, `freight_estimate`, `freight_final`, `total`, `refunded`, tout en unités mineures), paiement, adresse, opérateur assigné, `idem_key`.
- `sf_order_lines` : offre 1688, SKU, titre et variante EN et CN, qté, prix ¥, poids, **statut**, motif d'exception, n° de commande 1688, colis.
- `sf_parcels` : colis domestique (transporteur, waybill unique, `expected | received | unmatched`, résultat QC, poids).
- `sf_qc_photos` : photos sur disque (`backend/sf_photos/`, hors git), type `product | label | damage | other`, sha256.
- `sf_shipments` : envoi international (poids, dimensions, transporteur, tracking).
- `sf_events` : journal de chaque transition (acteur, note). Sert aussi de suivi détaillé pour le client.
- `sf_operators` + `sf_operator_earnings` : jeton sha256, adresse et téléphone chinois, rémunération par colis et par envoi (unique par objet).

### 2.2 États

Le statut est porté par la **ligne**, car un panier = plusieurs vendeurs = plusieurs commandes 1688 et plusieurs colis :

```
pending_purchase ─purchase→ purchased ─add_waybill→ in_transit_cn ─qc_pass→ qc_passed ─pack→ packed ─ship→ shipped ─deliver→ delivered
   │ out_of_stock / variant_unavailable / price_changed        │ no_tracking (72 h, auto)   │ qc_fail / lost
   └──────────────────────────────→ exception ←────────────────┴────────────────────────────┘
exception ─substitute/retry→ pending_purchase | ─add_waybill→ in_transit_cn | ─accept_as_is→ qc_passed | ─refund→ refunded | ─cancel→ cancelled
```

Le statut de la **commande** est dérivé des lignes (`deriveOrderStatus`) : `awaiting_payment → purchasing → in_transit_cn → partly_at_hub → ready_to_ship → packing → shipped → delivered`, avec `action_required` dès qu'une ligne est en exception et `cancelled` s'il ne reste rien à livrer. Les exceptions `out_of_stock`, `variant_unavailable`, `price_changed` et `qc_fail` attendent une réponse du client (`needsCustomer`).

### 2.3 Flux SnapFox Operator (API faite, page en J2)

1. `POST /sf/op/scan {waybill}` : colis connu → articles attendus (photo SKU 1688 pour comparer) ; colis inconnu → enregistré `unmatched`, Tarik le rattache ensuite (la QC déjà faite est alors reprise automatiquement).
2. `POST /sf/op/parcels/:id/photos?kind=product|label|damage` (JPEG/PNG brut, 4 Mo max).
3. `POST /sf/op/parcels/:id/receive {result: ok|issue, issue_line_ids, note, weight_g}` → **refusé (422) tant que les photos `product` et `label` manquent** ; une note est obligatoire en cas de problème ; crédite ¥3 à l'opérateur.
4. `POST /sf/op/orders/:id/pack` quand toutes les lignes vivantes sont `qc_passed`.
5. `POST /sf/op/orders/:id/ship {weight_g, dims, carrier, tracking}` → tracking validé (8-40 alphanumériques), crédite ¥10.
6. `GET /sf/op/todo`, `GET /sf/op/me` (gains payés et impayés).

Livraison en Chine : l'adresse 1688 = nom, mobile et adresse de l'opérateur, avec la consigne `请送货上门，务必电话联系收件人，禁止放丰巢/快递柜/驿站。` (fournie dans la file d'achat).

### 2.4 Navigation vers 1688 + traduction sur place (J4)

- Bouton « Ouvrir sur 1688 » sur chaque fiche et chaque résultat : `https://detail.1688.com/offer/<id>.html` via `url_launcher` en mode externe → Android ouvre l'app 1688 si elle est installée et gère ce lien (**à vérifier sur un téléphone**), sinon le navigateur (m.1688.com). La bulle Fennec étant un overlay de service, elle reste au-dessus de l'app 1688.
- Depuis la bulle, sur 1688 : **« Traduire »** = capture (MediaProjection, déjà en place) → OCR ML Kit chinois **sur l'appareil** (`com.google.mlkit:text-recognition-chinese`, blocs avec coordonnées) → `POST /sf/translate` (blocs → EN) → calque transparent dessiné sur les zones d'origine, fermé au tap. Traduction : un **glossaire 1688 fixe** d'abord (包邮 = free domestic shipping, 现货 = in stock, 起批/起订量 = minimum order, 一件代发 = dropshipping, 混批 = mixed batch allowed, 预售 = pre-order, 尺码偏小 = runs small…), puis un LLM (OpenRouter, déjà utilisé) pour le reste, avec cache par texte. ML Kit Translate sur l'appareil ne sert que de secours hors ligne (trop littéral).
- **« Commander via SnapFox »** depuis la bulle : la capture lance la recherche photo, ou, si l'OCR trouve l'id d'offre / l'URL, ouvre directement la fiche SnapFox du produit.

## 3. Plan V1 par jalons

| # | Jalon | Contenu | Test |
|---|---|---|---|
| **J1 ✅** | Modèle de commande + API opérateurs | `backend/snapfox.js`, tables `sf_*`, machine à états, file d'achat, exceptions, balayage « pas de suivi », photos QC obligatoires, consolidation, gains opérateur | `cd backend && npm test` (3 tests, base en mémoire, flux complet + rupture + QC ratée + remboursement + colis inconnu) |
| J2 | Pages web Opérateur + Admin | `/sf/op` : page mobile zh/en servie par Node, scan caméra (`BarcodeDetector` de Chrome Android, saisie manuelle en secours), prise de photo, validation, emballage et expédition, gains. `/admin/snapfox` : file d'achat, exceptions, colis inconnus | Sur un téléphone Android avec un faux colis |
| J3 | App SnapFox + checkout | App Flutter séparée `snapfox/` (comme `tchipa2/`), EN, GBP, package distinct ; recherche photo, fiche EN, panier, devis détaillé ; Stripe Checkout + webhook → `paid` ; e-mail de connexion | Stripe en mode test |
| J4 | Fennec v2 | Bulle portée dans SnapFox + « Traduire l'écran » (OCR ML Kit + `/sf/translate`) + « Ouvrir sur 1688 » + « Commander via SnapFox » | Sur un téléphone, sur TikTok et sur l'app 1688 |
| J5 | Exceptions côté client | Choisir une autre variante ou le remboursement dans l'app, e-mails, suivi international | — |
| J6 | Lancement | snapfox.uk (nginx + HTTPS), fiche Play Store (déclarations overlay et MediaProjection), CGV | — |

## 4. Décisions à prendre (Tarik)

1. **App séparée ou dans Tchipa ?** Recommandation : app séparée (comme Tchipa 2). Public, langue, devise et paiement différents, et la boutique DZ reste intacte. Le backend reste commun.
2. **Prix UK** : commission (placeholder 10 %, minimum 3 £), fret au kilo (placeholder 12 £/kg, minimum 0,5 kg). Faut-il facturer le fret **estimé à la commande** ou faire payer le fret **réel après consolidation** (comme Superbuy/CSSBuy) ? Le modèle permet les deux (`freight_estimate_minor` / `freight_final_minor`).
3. **Qui achète sur 1688 ?** LovBuy (API, 5 %), un acheteur avec un compte 1688 et World Pay, ou l'opérateur lui-même. L'API J1 marche dans tous les cas (`purchase` = n° de commande 1688 saisi).
4. **Opérateurs Guangzhou** : qui, quelle adresse, quel tarif (placeholders : ¥3 par colis, ¥10 par envoi).
5. **Transport international** : ligne UK (YunExpress, 4PX, Tonlexing…). Le tracking est saisi à la main en V1.

## 5. Risques

- **TVA UK** : pour les envois de 135 £ ou moins, c'est le vendeur ou la marketplace qui doit facturer la TVA britannique (20 %) au moment de la vente. SnapFox, comme agent d'achat, doit vérifier son statut avec un comptable avant d'encaisser. Dans l'UE, c'est l'IOSS. Le formulaire de devis devra avoir une ligne TVA.
- **Stripe** : il faut une entité au UK (Ltd ou sole trader). Certaines catégories (contrefaçon, marques) sont interdites, et beaucoup de « dupes » 1688 sont des copies de marques : prévoir un filtre.
- **Play Store** : les overlays et la capture d'écran exigent des déclarations (foreground service `mediaProjection`) et une justification. La bulle est désactivée dans le build Play de Tchipa aujourd'hui.
- **TMAPI** : un seul fournisseur, avec quotas. Apify est le secours (voir les notes « lens »).
