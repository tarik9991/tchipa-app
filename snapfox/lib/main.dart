// SnapFox — find it cheaper on 1688 (UK / Europe / international).
// The real work happens in the fox bubble (android/.../FoxService.kt): drop it on a product anywhere
// on the phone → mini table of the cheapest matches on 1688 → open them in the browser → the fox
// translates the 1688 page. This Flutter part is the home screen: wake the fox (2 Android
// permissions), see it in your country's colours, change the country.

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

const kOrange = Color(0xFFFF6A00);
const kRed = Color(0xFFFF3D1F);
const kInk = Color(0xFF1A1A1A);
const kGrey = Color(0xFF6B6B6B);
const kBg = Color(0xFFFFF8F2);

const kCountryNames = {
  'GB': 'United Kingdom', 'FR': 'France', 'US': 'United States', 'IT': 'Italy', 'IE': 'Ireland',
  'DE': 'Germany', 'ES': 'Spain', 'NL': 'Netherlands', 'BE': 'Belgium', 'PT': 'Portugal', 'PL': 'Poland',
  'MA': 'Morocco', 'TN': 'Tunisia', 'DZ': 'Algeria', 'CA': 'Canada', 'AU': 'Australia',
};

void main() => runApp(const SnapFoxApp());

class SnapFoxApp extends StatelessWidget {
  const SnapFoxApp({super.key});
  @override
  Widget build(BuildContext context) => MaterialApp(
        title: 'SnapFox',
        debugShowCheckedModeBanner: false,
        theme: ThemeData(colorScheme: ColorScheme.fromSeed(seedColor: kOrange), useMaterial3: true,
            scaffoldBackgroundColor: kBg),
        home: const HomeScreen(),
      );
}

// Native side: MainActivity.kt, channel snapfox/fox.
class Fox {
  static const ch = MethodChannel('snapfox/fox');

  static Future<bool> running() async {
    try {
      return (await ch.invokeMethod<Map>('status'))?['running'] == true;
    } catch (_) {
      return false;
    }
  }

  static Future<bool> canOverlay() async {
    try {
      return await ch.invokeMethod<bool>('canOverlay') == true;
    } catch (_) {
      return false;
    }
  }

  static Future<String?> start() async {
    try {
      return await ch.invokeMethod<String>('start');
    } catch (_) {
      return null;
    }
  }

  static Future<void> stop() => ch.invokeMethod('stop').catchError((_) => null);
  // 📷 Camera (false) or gallery (true); results show in the fox's panel, so the fox must be out.
  static Future<void> photo({bool gallery = false}) => ch.invokeMethod('photo', gallery).catchError((_) => null);
  static Future<void> appSettings() => ch.invokeMethod('appSettings').catchError((_) => null);

  static Future<Map> country() async {
    try {
      return await ch.invokeMethod<Map>('country') ?? {};
    } catch (_) {
      return {};
    }
  }

  static Future<void> setCountry(String? iso) => ch.invokeMethod('setCountry', iso).catchError((_) => null);

  static final _png = <String, Uint8List>{};
  static Future<Uint8List?> png(String iso) async {
    if (_png.containsKey(iso)) return _png[iso];
    try {
      final b = await ch.invokeMethod<Uint8List>('foxPng', iso);
      if (b != null) _png[iso] = b;
      return b;
    } catch (_) {
      return null;
    }
  }
}

class FoxPicture extends StatelessWidget {
  final String iso;
  final double size;
  const FoxPicture({super.key, required this.iso, this.size = 160});
  @override
  Widget build(BuildContext context) => FutureBuilder<Uint8List?>(
        future: Fox.png(iso),
        builder: (_, s) => SizedBox(
          width: size,
          height: size,
          child: s.data == null
              ? Center(child: Text('🦊', style: TextStyle(fontSize: size * 0.5)))
              : Image.memory(s.data!, gaplessPlayback: true, filterQuality: FilterQuality.medium),
        ),
      );
}

// Activation steps (the user goes to Android's settings and comes back).
enum SetupStep { idle, overlay, blocked, capture }

class HomeScreen extends StatefulWidget {
  const HomeScreen({super.key});
  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> with WidgetsBindingObserver {
  bool _running = false;
  String _country = 'GB';
  String _currency = 'GBP';
  List<String> _countries = const [];
  SetupStep _step = SetupStep.idle;
  bool _away = false;
  bool _fromAppInfo = false;
  bool _captureRefused = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _refresh();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  Future<void> _refresh() async {
    final c = await Fox.country();
    final r = await Fox.running();
    if (!mounted) return;
    setState(() {
      _running = r;
      _country = (c['current'] as String?) ?? 'GB';
      _currency = (c['currency'] as String?) ?? 'GBP';
      _countries = List<String>.from(c['countries'] ?? const []);
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) return;
    if (_away) {
      _away = false;
      // The service starts a moment after « Start now »: give it time before checking.
      Future.delayed(const Duration(milliseconds: 600), _onBack);
    } else {
      _refresh();   // the fox may have been closed from its ✕ meanwhile
    }
  }

  Future<void> _onBack() async {
    if (!mounted) return;
    if (await Fox.running()) {
      setState(() { _running = true; _step = SetupStep.idle; });
      _snack('🦊 The fox is out! Open TikTok, Instagram or any shop and drag it onto a product.');
      return;
    }
    if (await Fox.canOverlay()) {
      if (_step == SetupStep.capture) {
        setState(() => _captureRefused = true);
      } else {
        _go();
      }
      return;
    }
    if (_fromAppInfo) {
      _fromAppInfo = false;
      _go();
    } else {
      setState(() => _step = SetupStep.blocked);
    }
  }

  Future<void> _go() async {
    final r = await Fox.start();
    if (!mounted) return;
    if (r == 'overlay') {
      setState(() { _step = SetupStep.overlay; _away = true; });
    } else if (r == 'ok') {
      setState(() { _step = SetupStep.capture; _captureRefused = false; _away = true; });
    } else {
      _snack('The fox is not available on this phone.');
    }
  }

  void _openAppInfo() {
    _fromAppInfo = true;
    _away = true;
    Fox.appSettings();
  }

  void _snack(String m) =>
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(m), duration: const Duration(seconds: 5)));

  Future<void> _pickCountry() async {
    final iso = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (_) => SafeArea(
        child: GridView.count(
          crossAxisCount: 4,
          padding: const EdgeInsets.fromLTRB(12, 0, 12, 16),
          shrinkWrap: true,
          children: [
            for (final c in _countries)
              InkWell(
                borderRadius: BorderRadius.circular(14),
                onTap: () => Navigator.pop(context, c),
                child: Column(mainAxisSize: MainAxisSize.min, children: [
                  FoxPicture(iso: c, size: 58),
                  const SizedBox(height: 4),
                  Text(kCountryNames[c] ?? c, textAlign: TextAlign.center, maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 11.5,
                          fontWeight: c == _country ? FontWeight.w800 : FontWeight.w500)),
                ]),
              ),
          ],
        ),
      ),
    );
    if (iso == null) return;
    await Fox.setCountry(iso);
    _refresh();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: SafeArea(
        child: ListView(padding: const EdgeInsets.fromLTRB(22, 18, 22, 28), children: [
          const Text('SnapFox', textAlign: TextAlign.center,
              style: TextStyle(fontSize: 30, fontWeight: FontWeight.w900, color: kInk, letterSpacing: -0.5)),
          const SizedBox(height: 4),
          const Text('Spot it anywhere. Find it cheaper, straight from the factory.',
              textAlign: TextAlign.center, style: TextStyle(fontSize: 15, color: kGrey)),
          const SizedBox(height: 18),
          Center(child: FoxPicture(iso: _country, size: 170)),
          const SizedBox(height: 6),
          Center(
            child: TextButton.icon(
              onPressed: _countries.isEmpty ? null : _pickCountry,
              icon: const Icon(Icons.public, size: 18),
              label: Text('Dressed for ${kCountryNames[_country] ?? _country} · prices in $_currency'),
            ),
          ),
          const SizedBox(height: 10),
          if (_step == SetupStep.idle) _mainCard() else _setupCard(),
          const SizedBox(height: 22),
          const _HowItWorks(),
          const SizedBox(height: 6),
          const Text(
              '⚠️ SnapFox doesn\'t sell branded goods. Copies of a brand (logo, name or design) are counterfeits: '
              'illegal to import into the UK and the EU, and seized by customs.',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12, color: kGrey, height: 1.35)),
        ]),
      ),
    );
  }

  Widget _mainCard() => _Card(children: [
        Text(_running ? 'The fox is on your screen' : 'Wake up the fox',
            style: const TextStyle(fontSize: 19, fontWeight: FontWeight.w800, color: kInk)),
        const SizedBox(height: 6),
        Text(
            _running
                ? 'Drag it onto a product in any app — it asks before searching. In a shop or in the street? Snap the product with your camera.'
                : 'It floats over TikTok, Instagram, any shop or website. Two quick Android permissions, under a minute.',
            style: const TextStyle(fontSize: 14.5, color: kGrey, height: 1.4)),
        const SizedBox(height: 14),
        if (_running) ...[
          _BigButton(label: '📷  Snap a product in front of you', onTap: () => Fox.photo()),
          const SizedBox(height: 8),
          TextButton(onPressed: () => Fox.photo(gallery: true), child: const Text('🖼  Search a photo from my gallery')),
          const SizedBox(height: 4),
        ],
        _BigButton(
            label: _running ? 'Put the fox away' : 'Wake up the fox',
            outlined: _running,
            onTap: () async {
              if (_running) {
                await Fox.stop();
                _refresh();
              } else {
                _go();
              }
            }),
      ]);

  Widget _setupCard() {
    final (String title, String text, String button, VoidCallback action) = switch (_step) {
      SetupStep.overlay => ('Step 1 of 2',
          'Find SnapFox in the list (🔍 at the top, or scroll), switch it on, then come back with the back arrow.',
          'Open the list', _go),
      SetupStep.blocked => ('Android is blocking SnapFox',
          'Normal for an app installed outside the Play Store. Open SnapFox in Settings, tap ⋮ at the top right, '
              'then « Allow restricted settings ». Come back here: we carry on by ourselves.',
          'Open settings', _openAppInfo),
      SetupStep.capture => ('Step 2 of 2',
          _captureRefused
              ? 'Tap « Start now » so the fox can see the product. It only looks at the screen when you ask it to.'
              : 'Tap « Start now ».',
          'Try again', _go),
      SetupStep.idle => ('', '', '', () {}),
    };
    return _Card(children: [
      Text(title, style: const TextStyle(fontSize: 19, fontWeight: FontWeight.w800, color: kInk)),
      const SizedBox(height: 6),
      Text(text, style: const TextStyle(fontSize: 14.5, color: kGrey, height: 1.4)),
      const SizedBox(height: 14),
      _BigButton(label: button, onTap: action),
      if (_step == SetupStep.overlay)
        TextButton(onPressed: _openAppInfo, child: const Text('Android says « App was denied access »?')),
      TextButton(onPressed: () => setState(() => _step = SetupStep.idle), child: const Text('Cancel')),
    ]);
  }
}

class _Card extends StatelessWidget {
  final List<Widget> children;
  const _Card({required this.children});
  @override
  Widget build(BuildContext context) => Container(
        padding: const EdgeInsets.all(18),
        decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(20),
            boxShadow: const [BoxShadow(color: Color(0x14000000), blurRadius: 18, offset: Offset(0, 6))]),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
      );
}

class _BigButton extends StatelessWidget {
  final String label;
  final VoidCallback onTap;
  final bool outlined;
  const _BigButton({required this.label, required this.onTap, this.outlined = false});
  @override
  Widget build(BuildContext context) => SizedBox(
        height: 52,
        child: outlined
            ? OutlinedButton(
                onPressed: onTap,
                style: OutlinedButton.styleFrom(shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14))),
                child: Text(label, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)))
            : FilledButton(
                onPressed: onTap,
                style: FilledButton.styleFrom(backgroundColor: kRed,
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14))),
                child: Text(label, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700))),
      );
}

class _HowItWorks extends StatelessWidget {
  const _HowItWorks();
  @override
  Widget build(BuildContext context) {
    const steps = [
      ('1', 'Drop the fox on a product — or snap it', 'In TikTok, Instagram, Amazon, any website. Or take a photo of anything in a shop or in the street.'),
      ('2', 'See the factory prices', 'About 10 matches from 1688, cheapest first, in your currency.'),
      ('3', 'Ask the fox', 'Tap the fox → « Talk to me »: sizes, stock, delivered price… type or just talk 🎤.'),
      ('4', 'Check it with your own eyes', 'Open the 1688 page, then tap the fox to translate it.'),
    ];
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      const Text('How it works', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: kInk)),
      const SizedBox(height: 10),
      for (final (n, t, d) in steps)
        Padding(
          padding: const EdgeInsets.only(bottom: 12),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            CircleAvatar(radius: 14, backgroundColor: kOrange,
                child: Text(n, style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w800))),
            const SizedBox(width: 12),
            Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(t, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: kInk)),
              Text(d, style: const TextStyle(fontSize: 13.5, color: kGrey, height: 1.35)),
            ])),
          ]),
        ),
    ]);
  }
}
