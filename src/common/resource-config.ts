export function configuredResourceName(
  configuredValue: string | undefined,
  environmentVariable: string,
  localDefault: string,
): string {
  const value = configuredValue?.trim();
  if (value) {
    return value;
  }
  if (
    process.env.NODE_ENV === 'production' ||
    process.env.AWS_LAMBDA_FUNCTION_NAME
  ) {
    throw new Error(`${environmentVariable} is required in production`);
  }
  return localDefault;
}
