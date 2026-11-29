import type { ProfileComponent } from './app-profile'

/**
 * How a component's permissions are worded. Pure (no Node imports), so the Profile tab and the
 * Markdown report share it.
 */

/** True when a caller needs some permission: android:permission, or a provider's read or write permission. */
export function componentGuarded(component: ProfileComponent): boolean {
  return Boolean(component.permission || component.readPermission || component.writePermission)
}

/** `perm`, or `perm; read perm2; write perm3` for a provider that splits them. */
export function guardText(component: ProfileComponent, show: (value: string) => string = (value) => value): string {
  const parts: string[] = []
  if (component.permission) parts.push(show(component.permission))
  if (component.readPermission) parts.push(`read ${show(component.readPermission)}`)
  if (component.writePermission) parts.push(`write ${show(component.writePermission)}`)
  return parts.join('; ')
}
