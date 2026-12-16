import 'package:flutter_test/flutter_test.dart';
import 'package:snapfox/main.dart';

void main() {
  testWidgets('home screen shows the wake-up button', (tester) async {
    await tester.pumpWidget(const SnapFoxApp());
    await tester.pump();
    expect(find.text('SnapFox'), findsOneWidget);
    expect(find.text('Wake up the fox'), findsWidgets);
  });
}
