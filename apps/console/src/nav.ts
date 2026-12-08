import {
  Home, Cpu, Share2, LayoutGrid, Shield, Globe, Server, Layers, Box, HardDrive, Database, FileText, Gauge, Bell, List,
  LayoutTemplate, Cloud, DollarSign, Settings, type LucideIcon,
} from 'lucide-react';

export interface NavItem { key: string; label: string; icon: LucideIcon; aws?: string; phase?: number; explainer?: string }
export interface NavGroup { label?: string; items: NavItem[] }

export const NAV: NavGroup[] = [
  { items: [
    { key: 'overview', label: 'Overview', icon: Home },
    { key: 'hardware', label: 'Hardware', icon: Cpu },
  ] },
  { label: 'Network', items: [
    { key: 'vpcs', label: 'VPCs', icon: Share2, aws: 'VPC', phase: 2, explainer: 'Your own private networks, each a block of addresses (CIDR).' },
    { key: 'subnets', label: 'Subnets', icon: LayoutGrid, aws: 'Subnet', phase: 2, explainer: 'Slices of a VPC: public, private, or data (no internet).' },
    { key: 'sgs', label: 'Security groups', icon: Shield, aws: 'Security group', phase: 2, explainer: 'Firewall rules that say who may reach what.' },
    { key: 'dns', label: 'DNS', icon: Globe, aws: 'Route 53', phase: 3, explainer: 'Friendly names like web-1.home.internal for your resources.' },
  ] },
  { label: 'Compute', items: [
    { key: 'instances', label: 'Instances', icon: Server, aws: 'EC2', phase: 3, explainer: 'Single containers you start, stop and size (t.nano … t.medium).' },
    { key: 'services', label: 'Services', icon: Layers, aws: 'ECS service', phase: 3, explainer: 'Keep N copies running, with health checks and rolling updates.' },
    { key: 'images', label: 'Images', icon: Box, aws: 'AMI / ECR', phase: 3, explainer: 'The starting points for instances, pinned to exact versions.' },
    { key: 'volumes', label: 'Volumes', icon: HardDrive, aws: 'EBS', phase: 4, explainer: 'Disks you attach to instances, with size limits.' },
  ] },
  { label: 'Storage', items: [
    { key: 'buckets', label: 'Buckets', icon: Database, aws: 'S3', phase: 4, explainer: 'S3-compatible object storage on the laptop SSD.' },
  ] },
  { label: 'Observe', items: [
    { key: 'logs', label: 'Logs', icon: FileText, aws: 'CloudWatch Logs', phase: 5, explainer: 'Search and live-tail what every service prints.' },
    { key: 'metrics', label: 'Metrics & dashboards', icon: Gauge, aws: 'CloudWatch Metrics', phase: 5, explainer: 'Graphs for every instance and the host.' },
    { key: 'alarms', label: 'Alarms', icon: Bell, aws: 'CloudWatch Alarms', phase: 5, explainer: 'Rules that watch a metric and push a notification to your phone.' },
    { key: 'audit', label: 'Audit log', icon: List, aws: 'CloudTrail' },
  ] },
  { label: 'Build', items: [
    { key: 'templates', label: 'Templates (Stacks)', icon: LayoutTemplate, aws: 'CloudFormation', phase: 6, explainer: 'One YAML file that creates (and deletes) a whole setup.' },
  ] },
  { label: 'Hybrid AWS', items: [
    { key: 'aws', label: 'AWS stacks', icon: Cloud, aws: 'CloudFormation', phase: 7, explainer: 'Real AWS stacks in ap-south-1 you switch on and off.' },
    { key: 'costs', label: 'Costs & budgets', icon: DollarSign, aws: 'Cost Explorer · Budgets', phase: 7, explainer: 'What AWS costs right now, this month, and against your budget.' },
  ] },
  { items: [
    { key: 'settings', label: 'Settings', icon: Settings, aws: 'IAM · account settings', phase: 3, explainer: 'API keys for the hc CLI, notification targets, retention.' },
  ] },
];

export const ALL_ITEMS = NAV.flatMap((g) => g.items);
export const findItem = (key: string) => ALL_ITEMS.find((i) => i.key === key);
