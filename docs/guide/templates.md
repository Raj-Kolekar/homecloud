# Templates and stacks: one YAML file for a whole setup

## What is a HomeCloud stack, and how is it different from AWS CloudFormation?
A HomeCloud stack is everything made from one YAML template: networks, databases, services, buckets and more. You create,
update and delete it as one thing. It works like AWS CloudFormation, with the same file shape (`Parameters`, `Resources`,
`Outputs`) and the same `!Ref`, `!GetAtt` and `!Sub`.

The difference: HomeCloud types start with `HC::`, not `AWS::`, and have their own properties. An AWS CloudFormation template
does not work in HomeCloud. For example, an AWS instance has `ImageId` and `InstanceType`; a HomeCloud instance has `Image`
(a container image) and `Size` (such as `t.micro`).

## Ask the Assistant to write a stack template
The HomeCloud Assistant can write a template. Say what should run, for example:

- "Build a stack template for a website with a database"
- "Make it 3 copies and add a bucket for photos"
- "Create a 3-tier stack: web, api and postgres, with alarms"

You can also paste an AWS CloudFormation template (up to 4,000 characters) and ask to convert it. The Assistant works out
what you want, HomeCloud builds the template, and it's checked with the same rules as the Stacks page before you see it. It
never deploys anything: you paste the template into **Templates (Stacks) → Create stack**.

## Deploy a stack from a template
In the HomeCloud Console:

1. Open **Templates (Stacks)** and press **Create stack**.
2. Type a stack name (2 to 40 lowercase letters, digits and dashes) and paste the YAML.
3. Press **Check and preview**. It lists every mistake at once, or shows the change set: what will be added, changed,
   replaced or removed.
4. Press **Create stack**. Follow it on the **Events** tab.

If a resource fails, HomeCloud removes everything the stack already made (rollback). From a terminal:

```bash
hc stack deploy my-stack -f my-stack.yaml
```

## Update or delete a stack
To change a HomeCloud stack, open it, edit the template and deploy the update. The change set says what happens to each
resource: **Modify** changes it in place, **Replace** deletes it and makes a new one, **Remove** deletes it. A failed update
goes back to the old template.

These change in place; every other change replaces the resource: a service's `Image`, `Size`, `Environment` and
`DesiredCount`; a bucket's `QuotaGiB`; a VPC's `EnableEndpoints`; a parameter's `Value`, `Type` and `Description`; a secret's `SecretString`; a topic's
`Subscriptions`; an alarm's threshold, comparison, minutes and topic.

Deleting the stack removes everything it made, in reverse order:

```bash
hc stack delete my-stack
```

## The shape of a template
A HomeCloud template has `Resources` and, if you like, `Description`, `Parameters` and `Outputs`. Resource and parameter
names use letters and digits only. Up to 60 resources.

```yaml
Description: A web service in its own network
Parameters:
  Copies: { Type: Number, Default: 2 }
Resources:
  Vpc:
    Type: HC::EC2::VPC
    Properties: { Name: !Sub "${HC::StackName}-vpc", CidrBlock: 10.50.0.0/16 }
  PublicSubnet:
    Type: HC::EC2::Subnet
    Properties: { VpcId: !Ref Vpc, Name: web, CidrBlock: 10.50.1.0/24, Type: public }
  Web:
    Type: HC::ECS::Service
    Properties:
      Name: !Sub "${HC::StackName}-web"
      Image: nginx:1.27-alpine
      Size: t.nano
      SubnetId: !Ref PublicSubnet
      DesiredCount: !Ref Copies
      Port: 80
Outputs:
  Url: { Value: !GetAtt Web.Url }
```

## !Ref, !GetAtt and !Sub in templates
HomeCloud templates connect resources with these. They also decide the order in which things are made.

- `!Ref Name` gives a parameter's value, or a resource's main id: a VPC id, subnet id, instance id, bucket name, queue name,
  secret name or parameter name.
- `!GetAtt Name.Attribute` reads one attribute, for example `!GetAtt Web.Url`.
- `!Sub "${HC::StackName}-web"` puts values inside text. `${Name}` works like `!Ref` and `${Name.Attribute}` like `!GetAtt`.
- `HC::StackName` is the stack's name and `HC::Region` is `home-1`.
- `DependsOn: Name` makes a resource wait for another one.

Put names through `!Sub "${HC::StackName}-..."` so two stacks don't clash. Functions such as `!Join`, `!If` and `!FindInMap`
don't exist in HomeCloud.

## Template types for networks: VPC, subnet, security group
**HC::EC2::VPC** needs `Name` and `CidrBlock` (/16 to /24, private range, not used by another VPC). Optional:
`EnableEndpoints: true`, so apps inside can call `sqs.home.internal`, `ssm.home.internal` and the others. Attributes:
`VpcId`, `CidrBlock`.

**HC::EC2::Subnet** needs `VpcId`, `Name` and `CidrBlock` (inside the VPC, /16 to /28). Optional: `Type` = `public`
(services get a web address), `private` (the default) or `data` (no internet). Attributes: `SubnetId`, `CidrBlock`,
`VpcId`.

**HC::EC2::SecurityGroup** needs `VpcId` and `GroupName`. Optional: `Description`, `SubnetIds` (where it applies; HomeCloud
attaches security groups to subnets, not to instances) and `Ingress`. Attribute: `GroupId`.

```yaml
Ingress: [{ Protocol: tcp, Port: 5432, Source: 10.50.1.0/24, Description: web tier }]
SubnetIds: [!Ref DataSubnet]
```

## Template type HC::EC2::Instance
An instance in a HomeCloud template needs `Name`, `Image`, `Size` and `SubnetId`. Optional: `Port`, `Environment` and
`Volumes`. Attributes: `InstanceId`, `PrivateIp`, `DnsName`.

- `Image` is a container image with an exact tag, such as `postgres:17.6-alpine`. There are no AMI ids.
- `Size` is `t.nano`, `t.micro`, `t.small`, `t.medium` or `g.small`. AWS names such as `t3.micro` don't work.
- Security groups go on the subnet, not here.

```yaml
Db:
  Type: HC::EC2::Instance
  Properties:
    Name: !Sub "${HC::StackName}-db"
    Image: postgres:17.6-alpine
    Size: t.small
    SubnetId: !Ref DataSubnet
    Port: 5432
    Environment:
      POSTGRES_PASSWORD: !Sub "secret:${DbPassword}"
      PGDATA: /var/lib/postgresql/data/pgdata
    Volumes: [{ VolumeId: !Ref DbData, Path: /var/lib/postgresql/data }]
```

## Template type HC::ECS::Service
A service in a HomeCloud template needs `Name`, `Image`, `Size` and `SubnetId`. Optional: `DesiredCount` (1 to 10 copies, 1
if left out), `Port`, `HealthPath` (`/` if left out) and `Environment`. Attributes: `ServiceId`, `Url`, `DnsName`.

Use a service, not an instance, for a website: only services get an address for the browser, and only in a `public` subnet
with a `Port`. `Url` is the path, such as `/svc/my-stack-web/`; open it at `http://127.0.0.1:8088` plus that path.

```yaml
Web:
  Type: HC::ECS::Service
  Properties:
    Name: !Sub "${HC::StackName}-web"
    Image: nginx:1.27-alpine
    Size: t.nano
    SubnetId: !Ref PublicSubnet
    DesiredCount: 2
    Port: 80
```

## Template types for storage: bucket and volume
**HC::S3::Bucket** needs `BucketName` (3 to 63 lowercase letters, digits, dashes and dots). Optional: `QuotaGiB`, a size
limit. Attributes: `BucketName`, `Arn`. A stack can't delete a bucket that still has files in it.

**HC::EBS::Volume** needs `Name` and `SizeGiB`. Attribute: `VolumeId`. Attach it with `Volumes` on an instance; services
can't have volumes.

```yaml
Files:
  Type: HC::S3::Bucket
  Properties: { BucketName: !Sub "${HC::StackName}-files", QuotaGiB: 1 }
DbData:
  Type: HC::EBS::Volume
  Properties: { Name: !Sub "${HC::StackName}-data", SizeGiB: 2 }
```

## Template types for settings: parameter, secret, AppConfig
**HC::SSM::Parameter** needs `Name` (a path such as `/web/title`) and `Value`. Optional: `Type` (`String`, `StringList` or
`SecureString`), `Description`, `KeyId`. Attributes: `Name`, `Type`, `Version`.

**HC::SecretsManager::Secret** needs `Name`. Optional: `SecretString` (the value) or `GenerateSecretString` (HomeCloud makes
one), `Description`, `KmsKeyId`. Attributes: `Name`, `Arn`. Don't write real passwords in a template; let HomeCloud make them.

**HC::AppConfig::Application** needs `Name`. Optional: `Environments`, `Profiles`. Attribute: `ApplicationId`.

```yaml
DbPassword:
  Type: HC::SecretsManager::Secret
  Properties: { Name: !Sub "${HC::StackName}/db-password", GenerateSecretString: { PasswordLength: 24 } }
```

In `Environment`, use `!Sub "secret:${DbPassword}"` for a secret and `!Sub "ssm:${Title}"` for a parameter.

## Template types for queues, topics and alarms
**HC::SQS::Queue** needs `QueueName`. Optional: `FifoQueue`, `VisibilityTimeout`, `MessageRetentionPeriod`,
`DeadLetterQueue`, `MaxReceiveCount`. Attributes: `QueueName`, `QueueUrl`, `Arn`.

**HC::SNS::Topic** needs `TopicName`. Optional: `Subscriptions`, with `Protocol` `phone`, `sqs` or `http`. Attributes:
`TopicId`, `TopicArn`, `TopicName`.

**HC::CloudWatch::Alarm** needs `AlarmName`, `Kind`, `Comparison` and `Threshold`. Optional: `Target`, `Query`,
`ForMinutes`, `TopicId`. Attribute: `AlarmId`. `Kind` is `service-unhealthy`, `instance-down`, `ram-high`, `disk-high`,
`battery-low`, `on-battery`, `volume-full`, `bucket-full` or `custom`.

```yaml
WebDown:
  Type: HC::CloudWatch::Alarm
  Properties: { AlarmName: web is down, Kind: service-unhealthy, Target: !Ref Web, Comparison: ">", Threshold: 0, TopicId: !Ref Alerts }
```

## Connect a website to a database in a template
In a HomeCloud template, put the website (a service) in a `public` subnet and the database (an instance) in a `data`
subnet. Then:

- Give the website the database's **private address**: `DB_HOST: !GetAtt Db.PrivateIp`. A name such as
  `my-stack-db.home.internal` (`DnsName`) only works inside the database's own subnet.
- Give both the same generated password: `!Sub "secret:${DbPassword}"`.
- Add a security group on the data subnet that allows port 5432 only from the website's subnet.
- Keep the database's files on a volume.

The private address can change when the database is stopped and started. `templates/interview-demo.yaml` in the HomeCloud
folder is a complete example.

## Convert an AWS CloudFormation template to HomeCloud
Most AWS types have a HomeCloud type with other properties:

| AWS CloudFormation | HomeCloud |
|---|---|
| `AWS::EC2::Instance` (`ImageId`, `InstanceType`) | `HC::EC2::Instance` (`Image`, `Size`) |
| `AWS::ECS::Service` + task definition + load balancer | `HC::ECS::Service` |
| `AWS::RDS::DBInstance` | `HC::EC2::Instance` with PostgreSQL, plus a volume and a secret |
| `AWS::EC2::SecurityGroup` (`SecurityGroupIngress`) | `HC::EC2::SecurityGroup` (`Ingress`, `SubnetIds`) |
| `AWS::S3::Bucket`, `AWS::SQS::Queue`, `AWS::SNS::Topic` | the same names with `HC::` |

HomeCloud has no Lambda, DynamoDB, RDS, API Gateway, CloudFront or Kubernetes. Internet gateways, route tables and IAM roles
aren't needed: leave them out.

## Template errors and how to fix them
What the HomeCloud Stacks page means when it says "Fix these first":

- **Not valid YAML: All mapping items must start at the same column:** the indentation is uneven. Use two spaces per level.
- **unknown Type "AWS::..."**: that's an AWS type. Use the `HC::` type.
- **unknown property ImageId (allowed: ...):** the property has another name in HomeCloud; the message lists the right ones.
- **Image is required:** add the missing property.
- **refers to X, which is not a resource or parameter here:** `!Ref` points at a name that isn't in the template.
- **has no attribute X; it has ...:** `!GetAtt` asks for something that type doesn't have.
- **These resources wait on each other in a circle:** two resources refer to each other. Remove one reference.
- **Parameter X has no Default, so give it a value:** add `Default` or pass `--param X=value`.

You can also paste the errors into the Assistant, right after it wrote the template.
