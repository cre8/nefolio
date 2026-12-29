-- Credentials got a format when mdoc was added. All earlier ones are SD-JWT VCs.
UPDATE `credential` SET `data` = json_set(
  json_remove(`data`, '$.vct'),
  '$.format', 'dc+sd-jwt',
  '$.type', json_extract(`data`, '$.vct'),
  '$.copies', json((
    SELECT json_group_array(json_object(
      'encoded', json_extract(copy.value, '$.compact'),
      'keyId', json_extract(copy.value, '$.keyId'),
      'uses', json_extract(copy.value, '$.uses')
    )) FROM json_each(`credential`.`data`, '$.copies') AS copy
  ))
) WHERE json_extract(`data`, '$.format') IS NULL;
