import 'package:flutter/material.dart';

// Shared Herness theme for form controls and navigation.
// Keep the Herness accent. Inter ships locally with its SIL OFL license.
String counted(int count, String one, String few, String many) {
  final form = switch (count % 100) {
    >= 11 && <= 14 => many,
    _ => switch (count % 10) {
      1 => one,
      >= 2 && <= 4 => few,
      _ => many,
    },
  };
  return '$count $form';
}

abstract final class Hn {
  static const ink = Color(0xff111111),
      muted = Color(0xff666666),
      line = Color(0xffe5e5e5),
      paper = Colors.white,
      soft = Color(0xfff8f8f8),
      fill = Color(0xfff6f6f7),
      green = Color(0xff067353),
      wash = Color(0xffe6f1ee),
      error = Color(0xffd32f2f),
      warning = Color(0xffc25400);
  static const md = 16.0, sm = 12.0, xs = 8.0, lg = 24.0;
  static const radius = BorderRadius.all(Radius.circular(12)),
      card = BorderRadius.all(Radius.circular(16));
  static const titleLarge = TextStyle(
        fontSize: 24,
        height: 1.3,
        fontWeight: FontWeight.w700,
        letterSpacing: -.24,
        color: ink,
      ),
      title = TextStyle(
        fontSize: 20,
        height: 1.4,
        fontWeight: FontWeight.w600,
        color: ink,
      ),
      subtitle = TextStyle(
        fontSize: 17,
        height: 1.4,
        fontWeight: FontWeight.w600,
        color: ink,
      ),
      body = TextStyle(
        fontSize: 16,
        height: 1.5,
        fontWeight: FontWeight.w400,
        color: ink,
        letterSpacing: 0,
      ),
      row = TextStyle(
        fontSize: 15,
        height: 1.35,
        fontWeight: FontWeight.w600,
        color: ink,
        letterSpacing: 0,
      ),
      note = TextStyle(
        fontSize: 14,
        height: 1.5,
        fontWeight: FontWeight.w400,
        color: muted,
        letterSpacing: 0,
      ),
      label = TextStyle(
        fontSize: 13,
        height: 1.4,
        fontWeight: FontWeight.w500,
        color: muted,
      ),
      button = TextStyle(
        fontSize: 15,
        height: 1.2,
        fontWeight: FontWeight.w600,
        letterSpacing: 0,
      );
  static const _field = OutlineInputBorder(
    borderRadius: radius,
    borderSide: BorderSide.none,
  );
  static ThemeData theme() {
    const colors = ColorScheme.light(
      primary: green,
      onPrimary: paper,
      primaryContainer: wash,
      onPrimaryContainer: green,
      secondary: green,
      onSecondary: paper,
      secondaryContainer: wash,
      onSecondaryContainer: green,
      surface: paper,
      onSurface: ink,
      onSurfaceVariant: muted,
      surfaceContainerHighest: fill,
      error: error,
      outlineVariant: line,
      outline: line,
    );
    final text = ThemeData(colorScheme: colors).textTheme
        .copyWith(
          headlineMedium: titleLarge,
          titleLarge: title,
          titleMedium: subtitle,
          titleSmall: row,
          bodyLarge: body,
          bodyMedium: body,
          bodySmall: note,
          labelLarge: button,
        )
        .apply(fontFamily: 'Inter');
    return ThemeData(
      useMaterial3: true,
      colorScheme: colors,
      fontFamily: 'Inter',
      textTheme: text,
      splashFactory: InkRipple.splashFactory,
      scaffoldBackgroundColor: soft,
      dividerColor: line,
      dividerTheme: const DividerThemeData(color: line, thickness: 1, space: 1),
      iconTheme: const IconThemeData(size: 22, color: ink),
      textSelectionTheme: const TextSelectionThemeData(
        cursorColor: green,
        selectionColor: Color(0x33067353),
        selectionHandleColor: green,
      ),
      appBarTheme: AppBarTheme(
        backgroundColor: soft,
        scrolledUnderElevation: 0,
        centerTitle: false,
        titleSpacing: md,
        titleTextStyle: text.titleLarge,
        actionsIconTheme: const IconThemeData(size: 22, color: ink),
      ),
      listTileTheme: ListTileThemeData(
        titleTextStyle: text.titleSmall,
        subtitleTextStyle: text.bodySmall,
        horizontalTitleGap: sm,
        minVerticalPadding: sm,
        contentPadding: const EdgeInsets.symmetric(horizontal: md),
        minLeadingWidth: 20,
        iconColor: muted,
      ),
      cardTheme: const CardThemeData(
        elevation: 0,
        margin: EdgeInsets.zero,
        color: paper,
        shape: RoundedRectangleBorder(borderRadius: card),
        clipBehavior: Clip.antiAlias,
      ),
      dialogTheme: DialogThemeData(
        shape: const RoundedRectangleBorder(borderRadius: card),
        backgroundColor: paper,
        titleTextStyle: text.titleLarge,
        contentTextStyle: text.bodyMedium,
      ),
      popupMenuTheme: const PopupMenuThemeData(
        color: paper,
        shape: RoundedRectangleBorder(borderRadius: radius),
      ),
      bottomSheetTheme: const BottomSheetThemeData(
        backgroundColor: paper,
        modalBarrierColor: Color(0x8c000000),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.vertical(top: Radius.circular(16)),
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 52),
          padding: const EdgeInsets.symmetric(horizontal: lg, vertical: 6),
          shape: const RoundedRectangleBorder(borderRadius: radius),
          backgroundColor: green,
          foregroundColor: paper,
          iconSize: 18,
          textStyle: text.labelLarge,
          disabledBackgroundColor: green.withValues(alpha: .5),
          disabledForegroundColor: paper,
        ),
      ),
      floatingActionButtonTheme: const FloatingActionButtonThemeData(
        elevation: 3,
        shape: RoundedRectangleBorder(borderRadius: radius),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: fill,
        border: _field,
        enabledBorder: _field,
        focusedBorder: const OutlineInputBorder(
          borderRadius: radius,
          borderSide: BorderSide(color: green, width: 1.5),
        ),
        errorBorder: const OutlineInputBorder(
          borderRadius: radius,
          borderSide: BorderSide(color: error, width: 1.5),
        ),
        hintStyle: text.bodyLarge?.copyWith(color: muted.withValues(alpha: .8)),
        contentPadding: const EdgeInsets.symmetric(
          horizontal: md,
          vertical: md,
        ),
      ),
    );
  }
}

class LoginSegment extends StatelessWidget {
  final bool password;
  final ValueChanged<bool>? onChanged;
  const LoginSegment({
    super.key,
    required this.password,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    final active = password ? Alignment.centerLeft : Alignment.centerRight;
    return DecoratedBox(
      decoration: const BoxDecoration(color: Hn.fill, borderRadius: Hn.radius),
      child: Padding(
        padding: const EdgeInsets.all(3),
        child: Stack(
          children: [
            Positioned.fill(
              child: AnimatedAlign(
                duration: MediaQuery.disableAnimationsOf(context)
                    ? Duration.zero
                    : const Duration(milliseconds: 360),
                curve: Curves.easeOutCubic,
                alignment: active,
                child: const FractionallySizedBox(
                  widthFactor: .5,
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      color: Hn.paper,
                      borderRadius: BorderRadius.all(Radius.circular(9)),
                      boxShadow: [
                        BoxShadow(
                          offset: Offset(0, 1),
                          blurRadius: 6,
                          color: Color(0x14000000),
                        ),
                      ],
                    ),
                    child: SizedBox.expand(),
                  ),
                ),
              ),
            ),
            Row(
              children: [
                for (final mode in [true, false])
                  Expanded(
                    child: Semantics(
                      selected: password == mode,
                      button: true,
                      child: GestureDetector(
                        behavior: HitTestBehavior.opaque,
                        onTap: onChanged == null || password == mode
                            ? null
                            : () => onChanged!(mode),
                        child: Container(
                          constraints: const BoxConstraints(minHeight: 38),
                          alignment: Alignment.center,
                          padding: const EdgeInsets.symmetric(
                            vertical: 6,
                            horizontal: 4,
                          ),
                          child: Text(
                            mode ? 'Логин и пароль' : 'Ключ сервера',
                            textAlign: TextAlign.center,
                            style: Hn.button.copyWith(
                              fontSize: 14,
                              color: password == mode ? Hn.ink : Hn.muted,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class AuthField extends StatelessWidget {
  final String label, hint;
  final TextEditingController controller;
  final TextInputType? keyboard;
  final bool enabled, secret;
  final VoidCallback? submit, toggle;
  const AuthField(
    this.label,
    this.controller, {
    super.key,
    this.hint = '',
    this.keyboard,
    this.secret = false,
    this.submit,
    this.toggle,
    required this.enabled,
  });
  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      Text(label, style: Hn.label),
      const SizedBox(height: 6),
      Semantics(
        label: label,
        child: TextField(
          controller: controller,
          enabled: enabled,
          obscureText: secret,
          autocorrect: false,
          enableSuggestions: false,
          smartDashesType: SmartDashesType.disabled,
          smartQuotesType: SmartQuotesType.disabled,
          keyboardType: keyboard,
          style: Hn.body,
          textInputAction: submit == null
              ? TextInputAction.next
              : TextInputAction.done,
          onSubmitted: submit == null ? null : (_) => submit!(),
          decoration: InputDecoration(
            hintText: hint,
            suffixIcon: toggle == null
                ? null
                : IconButton(
                    tooltip: secret ? 'Показать пароль' : 'Скрыть пароль',
                    icon: Icon(
                      secret
                          ? Icons.visibility_outlined
                          : Icons.visibility_off_outlined,
                      size: 18,
                      color: Hn.muted,
                    ),
                    onPressed: enabled ? toggle : null,
                  ),
          ),
        ),
      ),
    ],
  );
}
