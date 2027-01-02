import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { VerifiedText } from '~/components/VerifiedText/VerifiedText';
import { ScanResultCode } from '~/shared/utils/prisma/enums';

// The file-scan mark is a radar, not a shield: the shield is the SFW-only mark beside it on the
// model page, and two shields side by side read as one claim. Error is gray like Pending, not
// orange: both mean "not scanned" (decided 2026-10-23).
const file = (virus: ScanResultCode, pickle = virus, type = 'Model', name = 'file.zip') => ({
  name,
  type,
  virusScanResult: virus,
  virusScanMessage: null,
  pickleScanResult: pickle,
  pickleScanMessage: null,
  scannedAt: new Date('2026-10-01'),
});

const icons = () =>
  Array.from(document.querySelectorAll('svg.tabler-icon')).map((svg) => ({
    icon: Array.from(svg.classList).find((c) => c.startsWith('tabler-icon-')),
    color: (svg.parentElement as HTMLElement).style.color,
  }));

describe('VerifiedText icon', () => {
  test.each([
    [ScanResultCode.Success, 'Verified:', 'tabler-icon-radar-2', 'green'],
    [ScanResultCode.Danger, 'Unverified:', 'tabler-icon-alert-triangle', 'red'],
    [ScanResultCode.Pending, 'Unverified:', 'tabler-icon-radar-off', 'gray'],
    [ScanResultCode.Error, 'Unverified:', 'tabler-icon-radar-off', 'gray'],
  ])('%s shows %s with %s in %s', async (result, text, icon, color) => {
    renderWithProviders(<VerifiedText file={file(result)} />);
    await expect.element(page.getByText(text)).toBeInTheDocument();
    expect(icons()).toEqual([{ icon, color: `var(--mantine-color-${color}-6)` }]);
  });

  // A Training Data zip without a pickle result is judged by its virus scan alone (#13180).
  test.each([
    ['Training Data', ScanResultCode.Success, ScanResultCode.Pending, 'Verified:'],
    ['Training Data', ScanResultCode.Pending, ScanResultCode.Pending, 'Unverified:'],
    ['Training Data', ScanResultCode.Success, ScanResultCode.Danger, 'Unverified:'],
    ['Model', ScanResultCode.Success, ScanResultCode.Pending, 'Unverified:'],
  ])('%s with virus scan %s and pickle scan %s shows %s', async (type, virus, pickle, text) => {
    renderWithProviders(<VerifiedText file={file(virus, pickle, type)} />);
    const label = page.getByText(/^(Unv|V)erified:/);
    await expect.element(label).toBeInTheDocument();
    expect(label.element().textContent?.trim()).toBe(text);
  });

  test('a Training Data file that is not a zip still needs a pickle result', async () => {
    renderWithProviders(
      <VerifiedText
        file={file(ScanResultCode.Success, ScanResultCode.Pending, 'Training Data', 'data.ckpt')}
      />
    );
    await expect.element(page.getByText('Unverified:')).toBeInTheDocument();
  });

  test('an infected Training Data zip shows the danger mark', async () => {
    renderWithProviders(
      <VerifiedText file={file(ScanResultCode.Danger, ScanResultCode.Pending, 'Training Data')} />
    );
    await expect.element(page.getByText('Unverified:')).toBeInTheDocument();
    expect(icons()).toEqual([
      { icon: 'tabler-icon-alert-triangle', color: 'var(--mantine-color-red-6)' },
    ]);
  });

  test('a clean Training Data zip says it passed a virus scan', async () => {
    renderWithProviders(
      <VerifiedText file={file(ScanResultCode.Success, ScanResultCode.Pending, 'Training Data')} />
    );
    await page.getByText(/ago$/).click();
    await expect.element(page.getByText('File Verified')).toBeVisible();
    expect(document.body.textContent).toContain('This file passed a virus scan.');
    expect(document.body.textContent).not.toContain('appears to be safe');
  });
});
