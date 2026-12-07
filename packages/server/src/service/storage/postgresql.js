const MySQL = require('./mysql.js');
const { toSqlOrder } = require('./order.js');

const mapKeys = ({ insertedat, createdat, updatedat, passwordchangedat, ...item }) => {
  const mapFields = {
    insertedAt: insertedat,
    createdAt: createdat,
    updatedAt: updatedat,
    passwordChangedAt: passwordchangedat,
  };

  for (const field in mapFields) {
    if (!mapFields[field]) {
      continue;
    }

    item[field] = mapFields[field];
  }

  return item;
};
module.exports = class extends MySQL {
  mapOrderField(field) {
    return super.mapOrderField(field).toLowerCase();
  }

  quoteIdentifier(value) {
    return `"${value.replaceAll('"', '""')}"`;
  }

  getSqlOrder(order, instance) {
    return toSqlOrder(this.getQueryOrder(order, instance), { nulls: true });
  }

  model(tableName) {
    return super.model(tableName.toLowerCase());
  }

  async select(where, options = {}) {
    const lowerWhere = {};

    for (const i in where) {
      lowerWhere[i.toLowerCase()] = where[i];
    }

    if (Array.isArray(options.field)) {
      options.field = options.field.map((field) => field.toLowerCase());
    }

    const data = await super.select(lowerWhere, options);

    return data.map(mapKeys);
  }

  async add(data) {
    Object.keys(data)
      .filter((key) => /[A-Z]/u.test(key))
      .forEach((key) => {
        const val = data[key];

        data[key.toLowerCase()] =
          val instanceof Date && key.endsWith('At')
            ? think.datetime(val, 'YYYY-MM-DD HH:mm:ss')
            : val;
        // oxlint-disable-next-line typescript/no-dynamic-delete
        delete data[key];
      });

    return super.add(data).then(mapKeys);
  }

  async update(data, where) {
    const normalizedData = Object.fromEntries(
      Object.entries(data).map(([key, value]) => [
        /[A-Z]/u.test(key) ? key.toLowerCase() : key,
        value,
      ]),
    );
    const normalizedWhere = Object.fromEntries(
      Object.entries(where).map(([key, value]) => [
        /[A-Z]/u.test(key) ? key.toLowerCase() : key,
        value,
      ]),
    );

    return super.update(normalizedData, normalizedWhere);
  }

  async count(...args) {
    let result = await super.count(...args);

    try {
      if (Array.isArray(result)) {
        result.forEach((r) => {
          r.count = Math.trunc(Number(r.count));
        });
      } else {
        result = Math.trunc(Number(result));
      }
    } catch (err) {
      console.log(err);
    }

    return result;
  }
};
