import { ConsentFooterButton } from './ConsentFooterButton';
import { useThirdPartyConsent } from './consent.context';

export function ManageConsentFooterLink() {
  const { required, reset } = useThirdPartyConsent();
  if (!required) return null;
  return <ConsentFooterButton onClick={reset}>Manage cookies</ConsentFooterButton>;
}
