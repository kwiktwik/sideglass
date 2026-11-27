package app.sideglass.audit.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val Accent = Color(0xFF1D6FD0)
private val AccentDark = Color(0xFF5AA9FF)

private val Light = lightColorScheme(
    primary = Accent,
    onPrimary = Color.White,
    background = Color(0xFFF4F5F7),
    surface = Color.White,
    onBackground = Color(0xFF1C212B),
    onSurface = Color(0xFF1C212B),
    error = Color(0xFFD64545),
)

private val Dark = darkColorScheme(
    primary = AccentDark,
    onPrimary = Color(0xFF04121F),
    background = Color(0xFF0F1115),
    surface = Color(0xFF161A21),
    onBackground = Color(0xFFD8DEE9),
    onSurface = Color(0xFFD8DEE9),
    error = Color(0xFFFF6B6B),
)

@Composable
fun AuditTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = if (isSystemInDarkTheme()) Dark else Light, content = content)
}
