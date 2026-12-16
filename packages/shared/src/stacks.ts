// Stacks (HomeCloud's CloudFormation). One YAML template describes resources; hc-api works out the
// order from the references, shows a change set before anything happens, and rolls back on failure.

export interface ResourceType {
  type: string; title: string; required: string[]; optional: string[];
  /** What !Ref gives you. */
  ref: string;
  /** What !GetAtt Name.<Attr> can read. */
  attrs: string[];
  /** Properties that change in place; anything else replaces the resource (delete, then create). */
  inPlace: string[];
}

const RESOURCE_TYPES: ResourceType[] = [
  { type: 'HC::EC2::VPC', title: 'VPC', required: ['Name', 'CidrBlock'], optional: ['EnableEndpoints'], ref: 'VPC id', attrs: ['VpcId', 'CidrBlock'], inPlace: ['EnableEndpoints'] },
  { type: 'HC::EC2::Subnet', title: 'Subnet', required: ['VpcId', 'Name', 'CidrBlock'], optional: ['Type'], ref: 'subnet id', attrs: ['SubnetId', 'CidrBlock', 'VpcId'], inPlace: [] },
  { type: 'HC::EC2::SecurityGroup', title: 'Security group', required: ['VpcId', 'GroupName'], optional: ['Description', 'Ingress', 'SubnetIds'], ref: 'security group id', attrs: ['GroupId'], inPlace: [] },
  { type: 'HC::EC2::Instance', title: 'Instance', required: ['Name', 'Image', 'Size', 'SubnetId'], optional: ['Port', 'Environment', 'Volumes'], ref: 'instance id', attrs: ['InstanceId', 'PrivateIp', 'DnsName'], inPlace: [] },
  { type: 'HC::ECS::Service', title: 'Service', required: ['Name', 'Image', 'Size', 'SubnetId'], optional: ['DesiredCount', 'Port', 'HealthPath', 'Environment'], ref: 'service id', attrs: ['ServiceId', 'Url', 'DnsName'], inPlace: ['Image', 'Size', 'Environment', 'DesiredCount'] },
  { type: 'HC::S3::Bucket', title: 'Bucket', required: ['BucketName'], optional: ['QuotaGiB'], ref: 'bucket name', attrs: ['BucketName', 'Arn'], inPlace: ['QuotaGiB'] },
  { type: 'HC::EBS::Volume', title: 'Volume', required: ['Name', 'SizeGiB'], optional: [], ref: 'volume id', attrs: ['VolumeId'], inPlace: [] },
  { type: 'HC::SSM::Parameter', title: 'Parameter', required: ['Name', 'Value'], optional: ['Type', 'Description', 'KeyId'], ref: 'parameter name', attrs: ['Name', 'Type', 'Version'], inPlace: ['Value', 'Type', 'Description'] },
  { type: 'HC::SecretsManager::Secret', title: 'Secret', required: ['Name'], optional: ['Description', 'SecretString', 'GenerateSecretString', 'KmsKeyId'], ref: 'secret name', attrs: ['Name', 'Arn'], inPlace: ['SecretString'] },
  { type: 'HC::SQS::Queue', title: 'Queue', required: ['QueueName'], optional: ['FifoQueue', 'VisibilityTimeout', 'MessageRetentionPeriod', 'DeadLetterQueue', 'MaxReceiveCount'], ref: 'queue name', attrs: ['QueueName', 'QueueUrl', 'Arn'], inPlace: [] },
  { type: 'HC::SNS::Topic', title: 'Topic', required: ['TopicName'], optional: ['Subscriptions'], ref: 'topic id', attrs: ['TopicId', 'TopicArn', 'TopicName'], inPlace: ['Subscriptions'] },
  { type: 'HC::CloudWatch::Alarm', title: 'Alarm', required: ['AlarmName', 'Kind', 'Comparison', 'Threshold'], optional: ['Target', 'Query', 'ForMinutes', 'TopicId'], ref: 'alarm id', attrs: ['AlarmId'], inPlace: ['Threshold', 'Comparison', 'ForMinutes', 'TopicId'] },
  { type: 'HC::AppConfig::Application', title: 'AppConfig application', required: ['Name'], optional: ['Environments', 'Profiles'], ref: 'application id', attrs: ['ApplicationId'], inPlace: [] },
];
export const RESOURCE_TYPE_LIST: readonly ResourceType[] = RESOURCE_TYPES;
export const resourceType = (t: string) => RESOURCE_TYPES.find((r) => r.type === t) ?? null;

export type StackStatus =
  | 'CREATE_IN_PROGRESS' | 'CREATE_COMPLETE' | 'ROLLBACK_IN_PROGRESS' | 'ROLLBACK_COMPLETE' | 'ROLLBACK_FAILED'
  | 'UPDATE_IN_PROGRESS' | 'UPDATE_COMPLETE' | 'UPDATE_ROLLBACK_IN_PROGRESS' | 'UPDATE_ROLLBACK_COMPLETE' | 'UPDATE_ROLLBACK_FAILED'
  | 'DELETE_IN_PROGRESS' | 'DELETE_FAILED';
export const stackBusy = (s: StackStatus) => s.endsWith('_IN_PROGRESS');
export const stackTone = (s: StackStatus): 'ok' | 'busy' | 'bad' => (stackBusy(s) ? 'busy' : /FAILED|ROLLBACK/.test(s) ? 'bad' : 'ok');

export type ChangeAction = 'Add' | 'Modify' | 'Replace' | 'Remove' | 'None';
export interface Change { logicalId: string; type: string; action: ChangeAction; changed: string[]; note: string }

export interface StackResourceView { logicalId: string; type: string; physicalId: string | null; status: string; reason: string; page: string | null }
export interface StackEventView { ts: number; logicalId: string; type: string; status: string; reason: string }
export interface StackView {
  id: string; name: string; status: StackStatus; statusReason: string | null; parameters: Record<string, string>;
  outputs: Record<string, string>; resources: StackResourceView[]; createdAt: number; updatedAt: number;
}
export interface TemplateCheck { ok: boolean; errors: string[]; parameters: { name: string; type: string; default: string | null; description: string }[]; resources: { logicalId: string; type: string; dependsOn: string[] }[] }

/** Stack names: like resource names (2–40 chars, lowercase letters, digits, "-"). */
export function checkStackName(n: string): { ok: boolean; error: string | null } {
  if (!n) return { ok: false, error: 'Enter a stack name, e.g. web-demo.' };
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(n)) return { ok: false, error: 'Use 2–40 lowercase letters, digits and "-", starting with a letter.' };
  return { ok: true, error: null };
}
