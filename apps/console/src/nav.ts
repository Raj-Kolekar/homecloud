import {
  Home, Cpu, Share2, LayoutGrid, Shield, Globe, Server, Layers, Box, HardDrive, Database, FileText, Gauge, Bell, List,
  LayoutTemplate, Cloud, DollarSign, Settings, SlidersHorizontal, KeyRound, Lock, MessageSquare, Webhook, Rocket, Archive, ArrowDownCircle, Sparkles, Users, TrendingUp, type LucideIcon,
} from 'lucide-react';

export interface NavItem { key: string; label: string; icon: LucideIcon; aws?: string; phase?: number; explainer?: string }
export interface NavGroup { label?: string; items: NavItem[] }

// Grouped the way the AWS console groups services (owner, 2026-12-12): what you run, where data lives, how it's
// connected, who may do what, how it's managed and watched. Same order on the phone's menu.
export const NAV: NavGroup[] = [
  { items: [
    { key: 'overview', label: 'Overview', icon: Home },
    { key: 'hardware', label: 'Hardware', icon: Cpu },
  ] },
  { label: 'Compute', items: [
    { key: 'instances', label: 'Instances', icon: Server, aws: 'EC2', explainer: 'Single containers you start, stop and size (t.nano … t.medium).' },
    { key: 'services', label: 'Services', icon: Layers, aws: 'ECS service', explainer: 'Keep N copies running, with health checks and rolling updates.' },
    { key: 'scaling', label: 'Auto Scaling groups', icon: TrendingUp, aws: 'ECS Service Auto Scaling', explainer: 'Add and remove copies of a service automatically to keep CPU near a target.' },
    { key: 'images', label: 'Images', icon: Box, aws: 'AMI / ECR', explainer: 'The starting points for instances, pinned to exact versions.' },
  ] },
  { label: 'Storage', items: [
    { key: 'buckets', label: 'Buckets', icon: Database, aws: 'S3', explainer: 'S3-compatible object storage on the laptop SSD.' },
    { key: 'volumes', label: 'Volumes', icon: HardDrive, aws: 'EBS', explainer: 'Disks you attach to instances, with size limits.' },
    { key: 'backups', label: 'Backups', icon: Archive, aws: 'AWS Backup', explainer: 'Nightly encrypted copies of HomeCloud to your hc-backup bucket in AWS, with restore drills.' },
  ] },
  { label: 'Networking', items: [
    { key: 'vpcs', label: 'VPCs', icon: Share2, aws: 'VPC', explainer: 'Your own private networks, each a block of addresses (CIDR).' },
    { key: 'subnets', label: 'Subnets', icon: LayoutGrid, aws: 'Subnet', explainer: 'Slices of a VPC: public, private, or data (no internet).' },
    { key: 'sgs', label: 'Security groups', icon: Shield, aws: 'Security group', explainer: 'Firewall rules that say who may reach what.' },
    { key: 'dns', label: 'DNS', icon: Globe, aws: 'Route 53', explainer: 'Friendly names like web-1.home.internal for your resources.' },
  ] },
  { label: 'Security & identity', items: [
    { key: 'users', label: 'Users & access', icon: Users, aws: 'IAM', explainer: 'Invite people with a role (Admin or Read-only), disable them, sign them out.' },
    { key: 'kms', label: 'KMS keys', icon: Lock, aws: 'KMS', explainer: 'The encryption keys that protect parameters, secrets and API keys.' },
    { key: 'secrets', label: 'Secrets', icon: KeyRound, aws: 'Secrets Manager', explainer: 'Passwords and keys with versions and one-click rotation.' },
  ] },
  { label: 'Management', items: [
    { key: 'templates', label: 'Templates (Stacks)', icon: LayoutTemplate, aws: 'CloudFormation', explainer: 'One YAML file that creates (and deletes) a whole setup.' },
    { key: 'parameters', label: 'Parameter Store', icon: SlidersHorizontal, aws: 'SSM Parameter Store', explainer: 'Settings your apps read at start-up (/web/db-url); SecureString values are encrypted.' },
    { key: 'appconfig', label: 'AppConfig', icon: Rocket, aws: 'AppConfig', explainer: 'Feature flags and settings rolled out gradually, with rollback.' },
    { key: 'audit', label: 'Audit log', icon: List, aws: 'CloudTrail' },
  ] },
  { label: 'Monitoring', items: [
    { key: 'metrics', label: 'Metrics & dashboards', icon: Gauge, aws: 'CloudWatch Metrics', explainer: 'Graphs for every instance and the host.' },
    { key: 'logs', label: 'Logs', icon: FileText, aws: 'CloudWatch Logs', explainer: 'Search and live-tail what every service prints.' },
    { key: 'alarms', label: 'Alarms', icon: Bell, aws: 'CloudWatch Alarms', explainer: 'Rules that watch a metric and push a notification to your phone.' },
  ] },
  { label: 'App integration', items: [
    { key: 'queues', label: 'Queues', icon: MessageSquare, aws: 'SQS', explainer: 'Message queues between parts of your app (standard or FIFO).' },
    { key: 'topics', label: 'Topics', icon: Webhook, aws: 'SNS', explainer: 'Publish once, deliver to your phone, a queue or a web address.' },
  ] },
  { label: 'AI', items: [
    { key: 'assistant', label: 'Assistant', icon: Sparkles, aws: 'Amazon Q', explainer: 'Ask HomeCloud about itself. A local model on the laptop GPU answers from the docs, with sources.' },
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
