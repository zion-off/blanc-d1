export interface CredentialVerifier {
  verify(presented: string): Promise<boolean>;
}
