import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Route } from '../privacy'

vi.mock('@/constants/routes', () => ({
  route: { settings: { privacy: '/settings/privacy' } },
}))
vi.mock('@/containers/SettingsMenu', () => ({
  default: () => <div data-testid="settings-menu" />,
}))
vi.mock('@/containers/HeaderPage', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

describe('Privacy settings (HP Victus local build)', () => {
  it('renders telemetry-disabled status with no analytics toggle', () => {
    const Component = (Route as any).options.component
    render(<Component />)
    expect(screen.getByText('Disabled')).toBeInTheDocument()
    expect(
      screen.getByText(/Telemetry disabled \(HP Victus local build\)/i)
    ).toBeInTheDocument()
  })
})
