-- The signer now notes here when a wallet is used, and only knows it from now on
UPDATE `user` SET `updated_at` = unixepoch() * 1000;
