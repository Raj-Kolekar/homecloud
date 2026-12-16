# Storage: buckets, photos, share links and volumes

## Create a bucket
A HomeCloud bucket stores files on the laptop's SSD and speaks the S3 protocol (AWS: S3). Open **Buckets → Create bucket**.

- **Name:** 3 to 63 characters: lowercase letters, digits, dashes and dots, starting and ending with a letter or digit.
- **Size limit:** 0.1 to 500 GB, or empty for no limit. Uploads that would go over it are refused: "Not enough room in
  photos: this file is 3 GB, but only 1.5 GB of its 5 GB limit is free."

You can change the limit later on the bucket's **Settings** tab, but not below what the bucket already holds. Buckets are
not public: people get files through the Console, a share link, or an access key.

## Create a bucket from the terminal
HomeCloud buckets are created in the Console (**Buckets → Create bucket**) or with a stack template. The aws CLI can't create
one: `aws s3 mb` and `aws s3api create-bucket` are refused, because each access key belongs to one existing bucket. The `hc`
CLI has `hc bucket ls` to list buckets, but no command to create one directly.

From a terminal, put the bucket in a template file, for example `files.yaml`, with this resource under `Resources`:

```yaml
  Files:
    Type: HC::S3::Bucket
    Properties: { BucketName: my-files, QuotaGiB: 5 }
```

Then deploy it:

```bash
hc stack deploy my-files -f files.yaml
```

Deleting the stack deletes the bucket, if it is empty.

## Upload, download and delete files
Open a HomeCloud bucket, tab **Objects**. **Upload files** takes one or more files of up to **1 GB each**; for bigger
files use the aws CLI. Each file has buttons to download, share and delete it.

Delete removes the file for good, unless versioning is on for the bucket. With versioning on it moves to **Recently
deleted** on the Settings tab for 30 days.

## Create a folder in a bucket
Open a HomeCloud bucket, tab **Objects**, and press **Create folder**. HomeCloud opens the new folder; **Upload files** then
puts files inside it. Open a folder first to create another one inside it.

- To delete a folder, delete what is in it, open it and press **Delete folder**. HomeCloud never deletes files in bulk.
- A folder can't be renamed. With the aws CLI you can move its files: `aws s3 mv --recursive s3://photos/old/ s3://photos/new/`.
- A folder you didn't create with **Create folder** (for example one made by `aws s3 cp`) disappears with its last file, as on AWS.

## Object list and count
The list shows the first 500 files of a folder. Uploads made with the aws CLI can take up to 30 seconds to change the
bucket's object count and size. Read-only users see the file names but can't open or download files.

## Photo gallery: view photos in a bucket
A HomeCloud bucket with mostly photos opens as a gallery, grouped by day. Switch between **Photos** and **List** above the
files; the choice is remembered per bucket. Click a photo for the full-screen viewer: arrow keys or swipe to move, Esc to
close, and buttons to download, share, see versions and delete.

It shows JPG, PNG, GIF, WebP, AVIF, BMP and HEIC/HEIF (Samsung and iPhone photos). Your browser makes the small
thumbnails and, for HEIC, a preview, so the laptop doesn't have to. They are stored in the bucket under the hidden
folder `.hc/`, which you can't use for your own files. Downloads always give the original file.

## Share a file with a link
In a HomeCloud bucket press the link button next to a file, choose how long the link works (**1 hour, 1 day or 7 days**)
and press **Create link** (AWS: a presigned URL). Copy it right away: HomeCloud stores only a hash and can't show it again.

Anyone who has the link and can reach the laptop over Tailscale can download that one file, without signing in. The
**Share links** tab lists active links with their download count and has a **Revoke** button. An old link answers "This
HomeCloud link has expired or was revoked. Ask for a new one."

If a link starts with `127.0.0.1` it opens only on the laptop. Set your Tailscale address under **Settings → Alerts →
Console address** first, then make the link again.

## Keep old versions of files and restore deleted ones
Versioning in HomeCloud is off by default, like in S3. Turn it on per bucket: **Settings → Versioning**. From then on the
old copy is kept each time a file is replaced or deleted in the Console.

- The newest **10** copies of each file are kept, for **30 days**. They count toward the bucket's size limit.
- The **Versions** button of a file lists its old copies. **Restore** makes one current again; the file it replaces is
  saved as a version first.
- **Recently deleted** (Settings tab) brings back deleted files.
- **Remove all saved versions** frees the space. Current files stay.

Files replaced or deleted with the aws CLI are **not** versioned, because the storage server (Garage) has no versioning.

## Use a bucket with the aws CLI
HomeCloud buckets work with the normal `aws s3` commands on the laptop, once the AWS CLI is installed on Windows
(`winget install -e --id Amazon.AWSCLI`, then open a new terminal). Open the bucket, tab **Access keys**, press
**Create access key**, and run the lines it shows. The secret is shown only once. They look like this:

```powershell
aws configure set aws_access_key_id <key-id> --profile homecloud
aws configure set aws_secret_access_key <secret> --profile homecloud
aws configure set region home-1 --profile homecloud
aws --profile homecloud --endpoint-url http://127.0.0.1:3900 s3 ls s3://photos/
aws --profile homecloud --endpoint-url http://127.0.0.1:3900 s3 cp photo.jpg s3://photos/
```

The S3 address `http://127.0.0.1:3900` works only on the laptop. A key belongs to the bucket where you made it. It is not
the same as an API key from Settings, which is for the `hc` CLI and for parameters and secrets.

## Delete a bucket
A HomeCloud bucket can be deleted only when it is empty; HomeCloud never deletes your files in bulk. Delete the files
first, then press **Delete** on the bucket's page and type its name. Its access keys and share links go with it.

Messages you may see:

- "photos still has 12 object(s). Delete them first": remove the files in the Console, or with
  `aws s3 rm s3://photos/ --recursive` and the bucket's access key.
- "photos has no files left, but 3 saved copies of old ones": open **Settings → Versioning → Remove all saved versions**,
  then delete the bucket.

If a stack made the bucket, deleting the stack stops at a bucket that still has files.

## Create a volume and attach it to an instance
A HomeCloud volume is a disk whose data stays when its instance is terminated (AWS: EBS). Open **Volumes → Create volume**,
give it a name and a size limit from 0.1 to 200 GB.

Attach it in one of two ways:

- when you **launch** an instance: pick the volume and a folder such as `/data`;
- later: **stop** the instance, press **Attach** on the volume, pick the instance and the folder, and start it again.

The folder must be your own, such as `/data`; system folders such as `/etc` or `/var` are refused. A volume can be attached
to one instance at a time. Services can't use volumes. If the instance is running you get "Stop web-1 first: a volume can
only be attached to a stopped instance".

## Volume size limit, detach and delete
The size limit of a HomeCloud volume is a soft limit. HomeCloud measures the volume every 60 seconds and shows
**over-quota** when it holds more, but it can't stop the app from writing. Create the alarm "Volume over its size limit"
to be told.

- **Detach:** stop the instance first, then press **Detach**. Terminating an instance also releases its volumes; the data
  stays.
- **Delete:** only a detached volume can be deleted. Everything on it is gone for good, so you type its name to confirm.

To keep a copy outside the laptop, tick the volume under **Backups → What's backed up**.
