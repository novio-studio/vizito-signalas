-- DEV_MODE only: 1 marks a watch created by /dev/demo, so /dev/demo-clear removes only those. NULL otherwise.
ALTER TABLE watches ADD COLUMN demo INTEGER;
