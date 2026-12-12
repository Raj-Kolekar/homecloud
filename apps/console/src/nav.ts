import {
  Home, Cpu, Share2, LayoutGrid, Shield, Globe, Server, Layers, Box, HardDrive, Database, FileText, Gauge, Bell, List,
  LayoutTemplate, Cloud, DollarSign, Settings, SlidersHorizontal, KeyRound, Lock, MessageSquare, Webhook, Rocket, Archive, ArrowDownCircle, Sparkles, type LucideIcon,
} from 'lucide-react';

export interface NavItem { key: string; label: string; icon: LucideIcon; aws?: string; phase?: number; explainer?: string }
export interface NavGroup { label?: string; items: NavItem[] }

export const NAV: NavGroup[] = [
  { items: [
    { key: 'overview', label: 'Overview', icon: Home },
    { key: 'hardware', label: 'Hardware', icon: Cpu },
  ] },
  { label: 'Network', items: [
    { key: 'vpcs', label: 'VPCs', icon: Share2, aws: 'VPC', explainer: 'Your own private networks, each a block of addresses (CIDR).' },
    { key: 'subnets', label: 'Subnets', icon: LayoutGrid, aws: 'Subnet', explainer: 'Slices of a VPC: public, private, or data (no internet).' },
    { key: 'sgs', label: 'Security groups', icon: Shield, aws: 'Security group', explainer: 'Firewall rules that say who may reach what.' },
    { key: 'dns', label: 'DNS', icon: Globe, aws: 'Route 53', explainer: 'Friendly names like web-1.home.internal for your resources.' },
  ] },
  { label: 'Compute', items: [
    { key: 'instances', label: 'Instances', icon: Server, aws: 'EC2', explainer: 'Single containers you start, stop and size (t.nano … t.medium).' },
    { key: 'services', label: 'Services', icon: Layers, aws: 'ECS service', explainer: 'Keep N copies running, with health checks and rolling updates.' },
    { key: 'images', label: 'Images', icon: Box, aws: 'AMI / ECR', explainer: 'The starting points for instances, pinned to exact versions.' },
    { key: 'volumes', label: 'Volumes', icon: HardDrive, aws: 'EBS', explainer: 'Disks you attach to instances, with size limits.' },
  ] },
  { label: 'Storage', items: [
    { key: 'buckets', label: 'Buckets', icon: Database, aws: 'S3', explainer: 'S3-compatible object storage on the laptop SSD.' },
    { key: 'backups', label: 'Backups', icon: Archive, aws: 'AWS Backup', explainer: 'Nightly encrypted copies of HomeCloud to your hc-backup bucket in AWS, with restore drills.' },
  ] },
  { label: 'Observe', items: [
    { key: 'logs', label: 'Logs', icon: FileText, aws: 'CloudWatch Logs', explainer: 'Search and live-tail what every service prints.' },
    { key: 'metrics', label: 'Metrics & dashboards', icon: Gauge, aws: 'CloudWatch Metrics', explainer: 'Graphs for every instance and the host.' },
    { key: 'alarms', label: 'Alarms', icon: Bell, aws: 'CloudWatch Alarms', explainer: 'Rules that watch a metric and push a notification to your phone.' },
    { key: 'audit', label: 'Audit log', icon: List, aws: 'CloudTrail' },
  ] },
  { label: 'AI', items: [
    { key: 'assistant', label: 'Assistant', icon: Sparkles, aws: 'Amazon Q', explainer: 'Ask HomeCloud about itself. A local model on the laptop GPU answers from the docs, with sources.' },
  ] },
  { label: 'App integration', items: [
    { key: 'parameters', label: 'Parameter Store', icon: SlidersHorizontal, aws: 'SSM Parameter Store', explainer: 'Settings your apps read at start-up (/web/db-url); SecureString values are encrypted.' },
    { key: 'secrets', label: 'Secrets', icon: KeyRound, aws: 'Secrets Manager', explainer: 'Passwords and keys with versions and one-click rotation.' },
    { key: 'kms', label: 'KMS keys', icon: Lock, aws: 'KMS', explainer: 'The encryption keys that protect parameters, secrets and API keys.' },
    { key: 'queues', label: 'Queues', icon: MessageSquare, aws: 'SQS', explainer: 'Message queues between parts of your app (standard or FIFO).' },
    { key: 'topics', label: 'Topics', icon: Webhook, aws: 'SNS', explainer: 'Publish once, deliver to your phone, a queue or a web address.' },
    { key: 'appconfig', label: 'AppConfig', icon: Rocket, aws: 'AppConfig', explainer: 'Feature flags and settings rolled out gradually, with rollback.' },
  ] },
  { label: 'Build', items: [
    { key: 'templates', label: 'Templates (Stacks)', icon: LayoutTemplate, aws: 'CloudFormation', explainer: 'One YAML file that creates (and deletes) a whole setup.' },
  ] },
  { label: 'Hybrid AWS', items: [
    { key: 'aws', label: 'AWS stacks', icon: Cloud, aws: 'CloudFormation', explainer: 'Real AWS stacks in ap-south-1 you switch on and off.' },
    { key: 'costs', label: 'Costs & budgets', icon: DollarSign, aws: 'Cost Explorer · Budgets', explainer: 'What AWS costs right now, this month, and against your budget.' },
  ] },
  { items: [
    { key: 'updates', label: 'Updates', icon: ArrowDownCircle, explainer: 'Install new HomeCloud versions from GitHub, with a health check and automatic rollback.' },
    { key: 'settings', label: 'Settings', icon: Settings, aws: 'IAM · account settings', explainer: 'Your profile, password, signed-in devices, limits and theme.' },
  ] },
];

export const ALL_ITEMS = NAV.flatMap((g) => g.items);
export const findItem = (key: string) => ALL_ITEMS.find((i) => i.key === key);
